import { randomUUID } from 'node:crypto';
import { findUserById } from '../db.ts';
import type { User } from '../types.ts';
import { audioTableExists } from './audio-identity.ts';
import { AudioJobError, type AudioJobs } from './audio-jobs.ts';
import { BookCastError } from './book-cast.ts';
import type { ReadingPlanDiffs } from './reading-plan-diff.ts';
import { atomic, digest, PlanConflict } from './reading-plan-store.ts';

export type RoleRecordingsRequest = {
  expected_cast_revision_id: string;
  character_id: string | null;
  voice_id?: string | null;
} & ({ scope: 'chapter'; chapter_ordinal?: number } | { scope: 'all' });
export type RoleRecordingsPreview = {
  diff_id: string; expires_at: number;
  chapter_count: number; segment_count: number; estimated_chars: number;
  estimates: { unit: string; min: number; max: number; incomplete: boolean }[];
  unknown_estimates: number; same_voice_count: number;
};
export type RoleRecordingsConfirmation = { diff_id: string; confirm: true; confirm_same_voice?: boolean };
export type RoleRecordingsResult = { job_id: string; cast_revision_id: string; binding_saved: boolean };

type Operations = ReturnType<ReadingPlanDiffs['recordingOperations']>;
const stale = () => new PlanConflict('diff_stale');
const invalid = () => new PlanConflict('invalid_selection', 400);
const id = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;

function fields(body: unknown, allowed: string[]) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !allowed.includes(k))) throw invalid();
}
function request(body: unknown): RoleRecordingsRequest {
  fields(body, ['scope', 'chapter_ordinal', 'character_id', 'voice_id', 'expected_cast_revision_id']);
  const data = body as RoleRecordingsRequest;
  if (!['chapter', 'all'].includes(data.scope) || !id(data.expected_cast_revision_id) ||
      (data.character_id !== null && !id(data.character_id)) ||
      ('voice_id' in data && !id(data.voice_id) && !(data.voice_id === null && data.character_id !== null)) ||
      ('chapter_ordinal' in data && (data.scope !== 'chapter' || !Number.isSafeInteger(data.chapter_ordinal) || data.chapter_ordinal! < 1)))
    throw invalid();
  return data;
}
function assertAdmin(diffs: ReadingPlanDiffs, admin: User) {
  const user = findUserById(diffs.db, admin.id);
  if (admin.role !== 'admin' || admin.disabled || user?.role !== 'admin' || user.disabled) throw new AudioJobError('admin_required', 403);
}
function summarize(ops: Operations) {
  const units = new Map<string, RoleRecordingsPreview['estimates'][number]>();
  let segment_count = 0, estimated_chars = 0, unknown_estimates = 0, same_voice_count = 0;
  for (const op of ops) {
    segment_count += op.replace.length;
    estimated_chars += op.chars;
    unknown_estimates += op.unknown;
    same_voice_count += op.sameVoice ?? 0;
    for (const estimate of Object.values(op.estimates)) {
      const total = units.get(estimate.unit);
      if (!total) units.set(estimate.unit, { ...estimate });
      else {
        total.min += estimate.min;
        total.max += estimate.max;
        total.incomplete ||= estimate.incomplete;
      }
    }
  }
  return { chapter_count: ops.length, segment_count, estimated_chars, estimates: [...units.values()], unknown_estimates, same_voice_count };
}

function review(diffs: ReadingPlanDiffs, admin: User, bookId: string, input: RoleRecordingsRequest, expectedBase?: string) {
  const base = diffs.snapshot(bookId);
  if (expectedBase && JSON.stringify(base) !== expectedBase) throw stale();
  if (base.cast_revision_id !== input.expected_cast_revision_id) throw new BookCastError('cast_changed');
  const cast = diffs.cast.getAdmin(bookId);
  if (!cast.ready || !cast.published) throw new BookCastError(cast.reason ?? 'cast_changed');
  const { character_id } = input;
  if (character_id !== null && !cast.characters.some(c => c.id === character_id)) throw new BookCastError('invalid_character', 400);
  const current = character_id === null ? cast.published.narration_voice_id
    : cast.published.assignments.find(a => a.character_id === character_id)?.voice_id ?? null;
  const binding = input.voice_id === undefined ? current : input.voice_id;
  const voice_id = binding ?? cast.published.narration_voice_id;
  if (!cast.voice_options.some(v => v.id === voice_id)) throw new BookCastError('invalid_voice', 400);
  let ordinal: number | null | undefined;
  if (input.scope === 'chapter') {
    if (input.chapter_ordinal !== undefined) ordinal = diffs.store.base(bookId, input.chapter_ordinal).chapter_ordinal;
    else {
      // Reading progress, prefetched chapters and another user's session are not listening positions.
      const position = audioTableExists(diffs.db, 'listening_progress') && diffs.db.prepare(`SELECT ordinal FROM listening_progress
        WHERE book_id=? AND user_id=? AND content_version=? ORDER BY touched DESC,rowid DESC LIMIT 1`)
        .get(bookId, admin.id, base.content_version);
      ordinal = position ? Number(position.ordinal) : null;
    }
  }
  const recordings = { character_id, voice_id };
  const operations = diffs.recordingOperations(bookId, base, recordings, ordinal);
  // A new publication also supersedes pending work outside the selected chapters.
  const change = binding !== current;
  if (operations.length) {
    const conflict = diffs.db.prepare(`SELECT 1 FROM tts_audio_manifests WHERE book_id=? AND cast_revision_id=?
      AND state='staging' AND (? OR chapter_ordinal IN (SELECT value FROM json_each(?))) LIMIT 1`)
      .get(bookId, base.cast_revision_id, Number(change), JSON.stringify(operations.map(op => op.ordinal)));
    if (conflict) throw new AudioJobError('regeneration_overlap');
  }
  const selection = { purpose: 'regenerate', publishedOnly: true, character_id, recordings, roleRequest: input, ordinal };
  return { base, selection, operations, change };
}

export function previewRoleRecordings(diffs: ReadingPlanDiffs, admin: User, bookId: string, body: unknown): RoleRecordingsPreview {
  return atomic(diffs.db, () => {
    assertAdmin(diffs, admin);
    const { base, selection, operations } = review(diffs, admin, bookId, request(body));
    const diff_id = randomUUID(), expires_at = Date.now() + 15 * 60_000;
    // Keep only a fingerprint until confirmation. Browsing many roles must not persist a
    // whole-book inventory per preview. Ordinary reading-plan/apply rejects this status.
    diffs.db.prepare(`DELETE FROM tts_plan_diffs WHERE book_id=? AND status='role_preview' AND expires_at<=?`)
      .run(bookId, Date.now());
    diffs.db.prepare(`INSERT INTO tts_plan_diffs(id,book_id,created_by,base_json,target_json,operations_json,status,expires_at)
      VALUES(?,?,?,?,?,?,'role_preview',?)`).run(diff_id, bookId, admin.id, JSON.stringify(base), JSON.stringify(selection),
        JSON.stringify(digest(operations)), expires_at);
    return { diff_id, expires_at, ...summarize(operations) };
  });
}

export function executeRoleRecordings(diffs: ReadingPlanDiffs, jobs: AudioJobs, admin: User, bookId: string,
  body: unknown): RoleRecordingsResult {
  return atomic(diffs.db, () => {
    assertAdmin(diffs, admin);
    fields(body, ['diff_id', 'confirm', 'confirm_same_voice']);
    const { diff_id, confirm, confirm_same_voice } = body as RoleRecordingsConfirmation;
    if (!id(diff_id) || (confirm_same_voice !== undefined && typeof confirm_same_voice !== 'boolean')) throw invalid();
    if (confirm !== true) throw new AudioJobError('regeneration_confirmation_required', 400);
    const row = diffs.db.prepare(`SELECT * FROM tts_plan_diffs WHERE id=? AND book_id=? AND created_by=?`)
      .get(diff_id, bookId, admin.id);
    if (!row) throw stale();
    const { roleRequest: input } = JSON.parse(String(row.target_json)) as { roleRequest?: RoleRecordingsRequest };
    if (!input) throw stale();
    if (row.job_id) {
      const { cast_revision_id } = JSON.parse(String(row.base_json));
      return { job_id: String(row.job_id), cast_revision_id, binding_saved: cast_revision_id !== input.expected_cast_revision_id };
    }
    if (row.status !== 'role_preview' || Number(row.expires_at) <= Date.now()) throw stale();
    // Re-evaluate even chapters absent from the preview. New clips there change the price and the scope.
    const { base, selection, operations, change } = review(diffs, admin, bookId, input, String(row.base_json));
    if (row.target_json !== JSON.stringify(selection) || JSON.parse(String(row.operations_json)) !== digest(operations)) throw stale();
    if (!operations.length) throw new PlanConflict('no_recordings');
    if (operations.some(op => op.sameVoice) && !confirm_same_voice) throw new PlanConflict('same_voice_confirmation_required', 400);
    if (change) {
      const next = diffs.cast.saveBinding(bookId, { content_version: base.content_version, analysis_revision_id: base.analysis_revision_id,
        expected_revision_id: input.expected_cast_revision_id, character_id: input.character_id, voice_id: input.voice_id });
      if (!next.cast_revision_id) throw stale();
      base.cast_revision_id = next.cast_revision_id;
      // The publication hook linked the old objects into new active manifests. Keep the original
      // object fingerprints and positions so apply() verifies every link before any paid work.
      for (const op of operations) {
        const inherited = diffs.store.active(diffs.store.base(bookId, op.ordinal), next.cast_revision_id);
        if (!inherited || inherited.plan_id !== op.planId) throw stale();
        op.previous = inherited.id;
      }
    }
    diffs.db.prepare(`UPDATE tts_plan_diffs SET base_json=?, operations_json=?, status='preview' WHERE id=?`)
      .run(JSON.stringify(base), JSON.stringify(operations), diff_id);
    const { job_id } = diffs.apply(admin, bookId, diff_id, jobs);
    if (!job_id) throw stale();
    return { job_id, cast_revision_id: base.cast_revision_id!, binding_saved: change };
  });
}
