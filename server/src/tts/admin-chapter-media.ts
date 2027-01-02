import { getChapter } from '../db.ts';
import type { Chapter } from '../types.ts';
import { adminAudioCastRevision, adminChapterTitle } from './admin-book-audio.ts';
import { chapterId, segmentId } from './audio-identity.ts';
import type { AudioInventory } from './audio-inventory.ts';
import type { ReadingRange } from './reading-plan.ts';
import type { ReadingPlanDiffs } from './reading-plan-diff.ts';
import { atomic, digest, physical, PlanConflict, sourceText } from './reading-plan-store.ts';
import type { AudioChapterScope, SharedAudioChapter, SharedAudioKey, SharedAudioRead } from './shared-audio.ts';

type RosterPart = ReadingRange & { character_id: string | null };

function chapterContext(diffs: ReadingPlanDiffs, bookId: string, ordinal: number) {
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) throw new PlanConflict('invalid_request', 400);
  const { db, cast, store } = diffs;
  const base = store.base(bookId, ordinal);
  const chapter = getChapter(db, bookId, ordinal)!;
  const scope: AudioChapterScope = { book_id: bookId, content_version: base.content_version, chapter_ordinal: ordinal };
  const revision = adminAudioCastRevision(db, cast, bookId, base.content_version);
  const manifest = revision ? store.active(base, revision) : undefined;
  const target = manifest ? physical(manifest) : revision ? store.audio.currentChapter({ ...scope, cast_revision_id: revision }) : null;
  // Manual edits can reuse both the chapter ordinal and the content version.
  const mediaRevision = (references: string) => digest([references, base.content_hash, chapter.id, chapter.contentHash, chapter.title]);
  return { base, scope, chapter, revision, manifest, target, mediaRevision };
}

function clipId(key: SharedAudioKey, hash: string | null) {
  return `${key.source}-${key.start}-${key.end}-${digest([segmentId(key), hash])}`;
}

function legacyRole(role: string | null | undefined): string | null {
  if (!role) return null;
  // Legacy pins use a JSON-encoded role ID. Older recordings may have no role metadata.
  try {
    const id: unknown = JSON.parse(role);
    return typeof id === 'string' ? id : null;
  } catch { return null; }
}

function validRange(chapter: Chapter, p: ReadingRange): boolean {
  return (p.source === 'heading' || p.source === 'text') && Number.isSafeInteger(p.start) && Number.isSafeInteger(p.end) &&
    p.start >= 0 && p.end > p.start && p.end <= sourceText(chapter, p.source).length;
}

function recordedClips(diffs: ReadingPlanDiffs, chapter: Chapter, target: SharedAudioChapter, roster: RosterPart[], legacy: boolean) {
  const { db, store } = diffs;
  const available = store.audio.chapterClips(target).filter(({ key }) => validRange(chapter, key));
  const byId = new Map(available.map(clip => [segmentId(clip.key), clip]));
  const expected = legacy ? db.prepare('SELECT expected FROM shared_audio_chapters WHERE id=?').get(chapterId(target))?.expected : null;
  if (legacy) {
    const ranges = typeof expected === 'string' ? (JSON.parse(expected) as string[]).map(id => {
      const [, source, start, end] = JSON.parse(id) as [string, ReadingRange['source'], number, number, number];
      return { source, start, end };
    }) : available.map(({ key }) => key);
    roster = ranges.filter(range => validRange(chapter, range)).map(range => ({
      ...range, character_id: legacyRole(byId.get(segmentId({ ...target, ...range }))?.record.role_key),
    })).sort((a, b) => Number(a.source === 'text') - Number(b.source === 'text') || a.start - b.start || b.end - a.end);
  }
  const clips = roster.map((p, position) => {
    const key = { ...target, source: p.source, start: p.start, end: p.end };
    const clip = byId.get(segmentId(key));
    const id = clipId(key, clip?.hash ?? null);
    return {
      id, position, source: p.source, start: p.start, end: p.end,
      text: sourceText(chapter, p.source).slice(p.start, p.end), character_id: p.character_id,
      actual_voice_id: clip?.record.actual_voice_id ?? null,
      ready: Boolean(clip), bytes: clip?.record.bytes ?? 0, duration_ms: clip?.duration_ms ?? null,
      audio_path: clip ? `/api/admin/tts/books/${encodeURIComponent(target.book_id)}/audio/${target.chapter_ordinal}/clips/${id}` : null,
    };
  });
  const latest = available.reduce<number | null>((time, clip) =>
    clip.generated_at === null ? time : Math.max(time ?? 0, clip.generated_at), null);
  return { clips, last_generated_at: latest === null ? null : new Date(latest).toISOString(), expected_segments: legacy ? (typeof expected === 'string' ? roster.length : null) : roster.length,
    bytes: [...new Map(available.map(clip => [clip.hash, clip.record.bytes])).values()].reduce((sum, bytes) => sum + bytes, 0) };
}

/** Administrative chapter queries must be reached through requireAdmin. Neither review nor
 * storage inspection dispatches a synthesis or analysis request. */
export function getAdminChapterMedia(diffs: ReadingPlanDiffs, bookId: string, ordinal: number) {
  return atomic(diffs.db, () => {
    const { db, store, cast } = diffs;
    const { scope, chapter, revision, manifest, target, mediaRevision } = chapterContext(diffs, bookId, ordinal);
    const recorded = manifest ? store.load(manifest.plan_id) : undefined;
    const media = target ? recordedClips(diffs, chapter, target, recorded?.parts ?? [], !target.manifest_id) :
      { clips: [], expected_segments: null, bytes: 0, last_generated_at: null };
    const reclaim = store.audio.chapterReclaimState(scope);
    const segments = media.clips.filter(clip => clip.ready).length;
    const failed = revision && db.prepare(`SELECT 1 FROM audio_jobs j JOIN audio_job_chapters c ON c.job_id=j.id
      WHERE j.book_id=? AND j.content_version=? AND j.cast_revision_id=? AND c.ordinal=?
      AND j.status='failed' AND c.completed=0 AND c.manifest_id IS ?
      AND c.ordinal=(SELECT min(ordinal) FROM audio_job_chapters WHERE job_id=j.id AND completed=0) LIMIT 1`)
      .get(bookId, scope.content_version, revision, ordinal, target?.manifest_id ?? null);
    const status = !segments && reclaim.reclaimed ? 'reclaimed' :
      media.expected_segments !== null && media.expected_segments > 0 && segments === media.expected_segments ? 'complete' :
      failed ? 'failed' : segments ? 'partial' : 'empty';
    const snapshot = diffs.snapshot(bookId);
    const review = diffs.review(bookId, ordinal, snapshot);
    const ready = review.analysis_revision_id !== null;
    const latestRevision = store.latestRevisionId(review, review.analysis_revision_id);
    const lines = ready ? review.parts.map(p => ({
      position: p.position, source: p.source, start: p.start, end: p.end,
      text: sourceText(chapter, p.source).slice(p.start, p.end), character_id: p.character_id,
      expression: p.expression ?? null,
    })) : [];
    const { characters, published } = cast.getAdmin(bookId);
    const binding = (manifest && cast.manifestCast(manifest.id)) ?? published;
    const names = new Map(characters.map(c => [c.id, c.name]));
    const assignments = new Map(binding?.assignments.map(a => [a.character_id, a.voice_id]));
    const voices = new Map<string, Set<string>>();
    for (const { character_id, actual_voice_id } of media.clips) {
      if (!character_id || !actual_voice_id) continue;
      const ids = voices.get(character_id) ?? new Set<string>();
      ids.add(actual_voice_id);
      voices.set(character_id, ids);
    }
    const roleIds = new Set(lines.flatMap(p => p.character_id && names.has(p.character_id) ? [p.character_id] : []));
    const roles = [...roleIds].map(character_id => ({
      character_id, name: names.get(character_id)!, voice_id: assignments.get(character_id) ?? binding?.narration_voice_id ?? null,
      actual_voice_ids: [...(voices.get(character_id) ?? [])],
    }));
    return {
      ...scope, title: adminChapterTitle(chapter.title, ordinal), cast_revision_id: revision,
      manifest_id: manifest?.id ?? null, media_revision: mediaRevision(reclaim.revision), status, segments,
      deletion_references: reclaim.segments,
      expected_segments: media.expected_segments, bytes: media.bytes, can_delete: reclaim.segments > 0 && !reclaim.blocked,
      clips: media.clips, last_generated_at: media.last_generated_at, analysis: { ready, lines }, roles,
      analysis_pending_audio: Boolean(latestRevision && latestRevision !== store.revisionId(manifest?.plan_id)),
      analysis_changed: Boolean(segments && recorded && recorded.input_digest !== review.input_digest),
    };
  });
}

/** Acquire the existing object's read lease against the same current chapter and object identity.
 * The caller owns release/renew for the HTTP response. No reader session/demand is created. */
export function readAdminChapterClip(diffs: ReadingPlanDiffs, bookId: string, ordinal: number, id: string): SharedAudioRead {
  const match = /^(heading|text)-(\d{1,16})-(\d{1,16})-[a-f0-9]{64}$/u.exec(id);
  if (!match) throw new PlanConflict('audio_not_found', 404);
  return atomic(diffs.db, () => {
    const { target, chapter } = chapterContext(diffs, bookId, ordinal);
    const range = { source: match[1] as ReadingRange['source'], start: Number(match[2]), end: Number(match[3]) };
    if (!target || !validRange(chapter, range)) throw new PlanConflict('audio_not_found', 404);
    const key = { ...target, ...range };
    try {
      const cached = diffs.store.audio.get(key, hash => clipId(key, hash) === id);
      if (cached) return cached;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'audio_corrupt') throw error;
    }
    throw new PlanConflict('audio_not_found', 404);
  });
}

export function deleteAdminChapterMedia(diffs: ReadingPlanDiffs, inventory: AudioInventory, bookId: string, ordinal: number,
  body: Record<string, unknown>) {
  if (body?.confirm !== true || typeof body.media_revision !== 'string' || !/^[a-f0-9]{64}$/u.test(body.media_revision) ||
      Object.keys(body).some(key => key !== 'confirm' && key !== 'media_revision')) throw new PlanConflict('invalid_request', 400);
  const expected = body.media_revision;
  const removed = atomic(diffs.db, () => {
    const { scope, mediaRevision } = chapterContext(diffs, bookId, ordinal);
    const state = diffs.store.audio.chapterReclaimState(scope);
    if (mediaRevision(state.revision) !== expected) throw new PlanConflict('media_changed');
    if (!state.segments && !state.reclaimed) throw new PlanConflict('audio_not_found', 404);
    const result = diffs.store.audio.removeChapterReferences(scope, state.revision);
    if (result.status === 'changed') throw new PlanConflict('media_changed');
    if (result.status === 'blocked') throw new PlanConflict('chapter_audio_conflict');
    inventory.chapterReclaimed(scope);
    return result;
  });
  // References and the durable suppression marker are committed before touching the filesystem.
  const reclaimed_bytes = diffs.store.audio.reclaimUnreferenced(removed.hashes);
  return { chapter_ordinal: ordinal, status: 'reclaimed' as const, removed_segments: removed.removed_segments, reclaimed_bytes };
}
