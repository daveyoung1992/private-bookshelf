import type { AiJobs } from '../analysis/ai-jobs.ts';
import { recordAudit } from '../audit.ts';
import { getChapter } from '../db.ts';
import type { User } from '../types.ts';
import type { AudioJobs } from './audio-jobs.ts';
import type { ReadingPlanDiffs } from './reading-plan-diff.ts';
import { atomic, digest, PlanConflict, sourceText } from './reading-plan-store.ts';
import { DEFAULT_FORMAT } from './formats.ts';
import { withPlaybackPause } from './virtual-wav.ts';
import type { ManagedTtsRouter } from './managed-router.ts';

const common = [
  'content_version',
  'content_hash',
  'analysis_revision_id',
  'cast_revision_id',
  'dictionary_revision_id',
] as const;
type Params = Record<string, unknown>;
function invalid(): never {
  throw new PlanConflict('invalid_request', 400);
}
function checkFields(body: Params, fields: readonly string[]) {
  if (Object.keys(body).some((k) => !fields.includes(k))) invalid();
}
function int(value: unknown, min = 1) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) invalid();
  return value;
}
function id(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) invalid();
  return value;
}
const nullableId = (v: unknown) => (v === null ? null : id(v));
const ok = (data: unknown, status = 200) => ({ status, data });

export function handleReadingAdmin(
  diffs: ReadingPlanDiffs,
  jobs: AudioJobs,
  ai: AiJobs,
  admin: User,
  bookId: string,
  method: string,
  path: string[],
  body: Params,
  query: URLSearchParams,
) {
  const { store, db } = diffs;
  const op = path.join('/');
  const current = diffs.snapshot(bookId);
  const { config: _, ...visible } = current;
  const audit = () =>
    recordAudit(db, {
      actor_id: admin.id,
      actor_username: admin.username,
      action: `admin.tts.reading_plan.${path[0]}`,
      target: bookId,
      outcome: 'success',
    });
  const checkBase = () => {
    const latest = diffs.snapshot(bookId);
    if (common.some((k) => latest[k] !== body[k])) throw new PlanConflict('diff_stale');
  };
  if (method === 'GET' && !op) {
    const ordinal = int(Number(query.get('chapter_ordinal') ?? 1));
    const offset = int(Number(query.get('offset') ?? 0), 0);
    const limit = int(Number(query.get('limit') ?? 50));
    if (limit > 100) invalid();
    const base = store.base(bookId, ordinal);
    const chapter = getChapter(db, bookId, ordinal)!;
    const plan = diffs.review(bookId, ordinal, current);
    const head = store.head(base);
    const active = current.cast_revision_id ? store.active(base, current.cast_revision_id) : undefined;
    const old = active?.parent_id
      ? db.prepare(`SELECT * FROM tts_audio_manifests WHERE id=? AND state='retained'`).get(active.parent_id)
      : null;
    const previous = !current.cast_revision_id && store.previousPlan(base);
    const rollback = previous
      ? { plan_revision_id: previous, manifest_id: null }
      : old?.retained_ready_json &&
          JSON.parse(String(old.retained_ready_json)).every(
            (item: { source: 'text' | 'heading'; start: number; end: number; hash: string }) =>
              store.audio.verifiedObjectHash(store.key(store.manifest(String(old.id)), item)) === item.hash,
          )
        ? { plan_revision_id: old.plan_id, manifest_id: old.id }
        : null;
    const unresolved = new Map(
      active
        ? db
            .prepare('SELECT position,unresolved_count FROM tts_manifest_entries WHERE manifest_id=?')
            .all(active.id)
            .map((r) => [r.position, r.unresolved_count] as const)
        : [],
    );
    const matchesActive = active && store.load(active.plan_id).input_digest === plan.input_digest;
    const parts = plan.parts.slice(offset, offset + limit).map((p) => ({
      position: p.position,
      source: p.source,
      start: p.start,
      end: p.end,
      text: sourceText(chapter, p.source).slice(p.start, p.end),
      character_id: p.character_id,
      pronunciations: p.pronunciations,
      pause_after_ms: p.pause_after_ms,
      pauses: plan.pauses?.filter(rule => rule.source === p.source && rule.end > p.start && rule.end <= p.end),
      expression: p.expression,
      ...(p.source === 'text' && plan.expressionConflicts?.some(offset => offset >= p.start && offset < p.end)
        && { expressionBoundaryConflict: true }),
      expressionOrigin: p.expressionOrigin,
      expressionEvidence: p.expressionEvidence,
      expressionEvidenceText: p.expressionEvidence?.map(({ start, end }) => chapter.text.slice(start, end)),
      unresolved_count: matchesActive ? (unresolved.get(p.position) ?? 0) : 0,
    }));
    const latestRevision = store.latestRevisionId(base, plan.analysis_revision_id);
    const status = plan.hintStatus ?? store.drafts.input(bookId, ordinal, plan.analysis_revision_id, current.draft_id).status;
    return ok({
      ...visible,
      chapter_ordinal: ordinal,
      review_digest: plan.input_digest,
      analysis_pending_audio: Boolean(latestRevision && latestRevision !== store.revisionId(active?.plan_id)),
      chapter_count: Number(db.prepare('SELECT count(*) n FROM chapters WHERE book_id=?').get(bookId)?.n),
      generation: head?.generation ?? 0,
      plan_revision_id: active?.plan_id ?? head?.plan_id ?? null,
      manifest_id: active?.id ?? null,
      rollback,
      status,
      offset,
      limit,
      total: plan.parts.length,
      parts,
    });
  }
  if (path[0] === 'jobs' && path[1]) {
    const job = ai.readingJobs.get(path[1]);
    if (!job || job.book_id !== bookId) throw new PlanConflict('job_not_found', 404);
    if (path.length === 2 && method === 'GET') return ok(job);
    if (path.length === 3 && path[2] === 'action' && method === 'POST') {
      checkFields(body, ['action']);
      const result = ai.readingJobs.action(job.id, id(body.action));
      audit();
      return ok(result);
    }
  }
  if (method === 'PUT' && op === 'annotations') {
    checkFields(body, [...common, 'expected_draft_id', 'operations']);
    return atomic(db, () => {
      checkBase();
      if (Array.isArray(body.operations)) {
        const reviews = new Map<number, ReturnType<typeof diffs.review>>();
        for (const edit of body.operations) {
          if (edit?.scope !== 'expression') continue;
          const ordinal = int(edit.chapter_ordinal);
          const plan = reviews.get(ordinal) ?? diffs.review(bookId, ordinal, current);
          reviews.set(ordinal, plan);
          if (!plan.parts.some(p => p.source === 'text' && p.character_id && p.start === edit.start && p.end === edit.end)) {
            throw new PlanConflict('invalid_anchor', 400);
          }
        }
      }
      const result = store.drafts.save(bookId, admin.id, nullableId(body.expected_draft_id), body.operations);
      audit();
      return ok(result);
    });
  }
  if (method !== 'POST') throw new PlanConflict('not_found', 404);
  if (op === 'diff') {
    checkFields(body, [...common, 'draft_id', 'start', 'end', 'purpose', 'character_id']);
    checkBase();
    if (body.draft_id !== current.draft_id) throw new PlanConflict('diff_stale');
    if (body.purpose !== 'migrate' && body.purpose !== 'regenerate') invalid();
    const result = diffs.preview(admin, bookId, {
      purpose: body.purpose,
      start: int(body.start),
      end: int(body.end),
      ...(body.character_id !== undefined && { character_id: nullableId(body.character_id) }),
    });
    audit();
    return ok(result);
  }
  if (!['analyze', 'apply', 'rollback'].includes(op)) throw new PlanConflict('not_found', 404);
  const requestId = id(body.request_id);
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(requestId)) invalid();
  const command = [admin.id, bookId, op, requestId] as const;
  const hash = digest(Object.entries(body).sort(([a], [b]) => a.localeCompare(b)));
  return atomic(db, () => {
    const previous = db
      .prepare(
        'SELECT input_digest,result_json FROM tts_plan_commands WHERE actor_id=? AND book_id=? AND operation=? AND request_id=?',
      )
      .get(...command);
    if (previous) {
      if (previous.input_digest !== hash) throw new PlanConflict('diff_stale');
      return JSON.parse(String(previous.result_json)) as ReturnType<typeof ok>;
    }
    let response: ReturnType<typeof ok>;
    if (op === 'analyze') {
      checkFields(body, [...common, 'request_id', 'start', 'end']);
      checkBase();
      response = ok({ job_id: ai.readingJobs.start(bookId, admin.id, int(body.start), int(body.end)).id }, 202);
    } else {
      if (body.confirm !== true) invalid();
      if (op === 'apply') {
        checkFields(body, ['request_id', 'diff_id', 'confirm']);
        const result = diffs.apply(admin, bookId, id(body.diff_id), jobs);
        response = ok(result, result.job_id ? 202 : 200);
      } else {
        checkFields(body, [
          ...common,
          'request_id',
          'confirm',
          'expected_generation',
          'chapter_ordinal',
          'plan_revision_id',
          'manifest_id',
        ]);
        checkBase();
        response = ok(
          diffs.rollback(
            bookId,
            int(body.chapter_ordinal),
            int(body.expected_generation),
            id(body.plan_revision_id),
            nullableId(body.manifest_id),
          ),
        );
      }
    }
    db.prepare(
      'INSERT INTO tts_plan_commands(actor_id,book_id,operation,request_id,input_digest,result_json) VALUES(?,?,?,?,?,?)',
    ).run(...command, hash, JSON.stringify(response));
    audit();
    return response;
  });
}

export async function auditionReadingPlan(
  diffs: ReadingPlanDiffs,
  router: Pick<ManagedTtsRouter, 'speak'>,
  admin: User,
  bookId: string,
  body: Params,
  signal: AbortSignal,
  authorize: () => void,
  monthlyLimit: number,
) {
  checkFields(body, [...common, 'draft_id', 'chapter_ordinal', 'position', 'voice_id', 'natural', 'review_digest']);
  if (body.natural !== undefined && typeof body.natural !== 'boolean') invalid();
  const { db } = diffs;
  const baseline = diffs.snapshot(bookId);
  const ordinal = int(body.chapter_ordinal);
  const beforeAttempt = () => {
    authorize();
    const current = diffs.snapshot(bookId);
    if (
      current.config !== baseline.config ||
      current.draft_id !== body.draft_id ||
      common.some((k) => body[k] !== current[k]) ||
      // Supplemental analysis can change part positions without changing the draft ID.
      (body.review_digest !== undefined && diffs.review(bookId, ordinal, current).input_digest !== body.review_digest)
    )
      throw new PlanConflict('diff_stale');
  };
  beforeAttempt();
  const plan = diffs.review(bookId, ordinal, baseline);
  const part = plan.parts[int(body.position, 0)];
  if (!part) invalid();
  const cast = diffs.cast.getAdmin(bookId);
  const active = cast.published && diffs.store.active(plan, cast.published.id);
  const published = (active && diffs.cast.manifestCast(active.id)) ?? cast.published;
  const voiceId =
    body.voice_id === undefined
      ? (published?.assignments?.find((a) => a.character_id === part.character_id)?.voice_id ??
        published?.narration_voice_id)
      : id(body.voice_id);
  if (!voiceId || !cast.voice_options.some((v) => v.id === voiceId)) throw new PlanConflict('invalid_voice', 400);
  const text = sourceText(getChapter(db, bookId, ordinal)!, part.source).slice(part.start, part.end);
  const chars = [...text].length;
  const audio = await router.speak({
    preview: true, bookId, personalLimit: monthlyLimit,
    userId: admin.id,
    text,
    voiceId,
    rate: 1,
    format: DEFAULT_FORMAT,
    castAssigned: true,
    reading: { start: part.start, marks: part.pronunciations,
      ...(!body.natural && part.expression && { expression: part.expression }),
      ...(!body.natural && part.softenExclamations && { softenExclamations: part.softenExclamations }) },
    signal,
    beforeAttempt,
  });
  let delivered = false;
  try {
    beforeAttempt();
    delivered = true;
  } finally {
    recordAudit(db, {
      actor_id: admin.id,
      actor_username: admin.username,
      action: 'admin.tts.reading_plan.audition',
      target: bookId,
      outcome: delivered ? 'success' : 'failure',
      detail: `chars=${chars}`,
    });
  }
  return { ...audio, audio: withPlaybackPause(audio.audio, part.pause_after_ms) };
}
