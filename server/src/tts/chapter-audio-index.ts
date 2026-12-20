import { getAdminBook, getChapter } from '../db.ts';
import type { Chapter } from '../types.ts';
import { audioTableExists, chapterId, segmentId, SHARED_AUDIO_RATE } from './audio-identity.ts';
import { DEFAULT_FORMAT } from './formats.ts';
import { PlanConflict, sameBase, sourceText, type Manifest, type Plan, type ReadingPlanStore } from './reading-plan-store.ts';
import { compileChapterPlan, ReadingPlanError, type ReadingRange } from './reading-plan.ts';

export type MediaPart = ReadingRange & {
  index: number; sentence_start: number; start_sample: number; end_sample: number;
  offset: number; length: number; hash: string; pause_after_ms?: number;
};

const audible = /[\p{L}\p{N}\p{S}]/u;
const lowSurrogate = /[\uDC00-\uDFFF]/u;

type IndexedPart = Omit<MediaPart, 'start_sample' | 'end_sample'>;
type IndexPart = ReadingRange & { sentence_start: number; expected_hash?: string; pause_after_ms?: number };
type LegacyPart = IndexPart & { character_id: string | null; expected_hash: string; voice_key: string | null };

// indexMedia admits only 24 kHz mono PCM16 for virtual playback.
const BYTES_PER_MS = 48;
// Some rendered clips include about half a second of trailing silence. The probe must
// reach actual speech before any padding can be removed.
const PROBE_BYTES = 960 * BYTES_PER_MS;
const KEEP_BYTES = 40 * BYTES_PER_MS;
const MIN_SAVING_BYTES = 100 * BYTES_PER_MS;
const LEFT_WORD_EDGE = /[\p{L}\p{N}\p{M}][\p{Zs}\t]*$/u;
const RIGHT_WORD_EDGE = /^[\p{Zs}\t]*[\p{L}\p{N}]/u;

/** Recover only the exact ordered ranges recorded by completed legacy chapter jobs. */
function legacyParts(store: ReadingPlanStore, manifest: Manifest, plan: Plan, chapter: Chapter): LegacyPart[] | null {
  const { db } = store;
  const { book_id, content_version, content_hash, chapter_ordinal, cast_revision_id, format, storage_chapter_id } = manifest;
  const analysis = plan.analysis_revision_id;
  if (plan.parts.length || !analysis || format !== DEFAULT_FORMAT || manifest.state !== 'active' ||
      storage_chapter_id !== chapterId({ book_id, content_version, chapter_ordinal, cast_revision_id }) ||
      store.active(plan, cast_revision_id)?.id !== manifest.id ||
      !['audio_jobs', 'audio_job_chapters', 'audio_job_segments'].every(table => audioTableExists(db, table))) return null;

  const binding = db.prepare(`SELECT c.expected, r.narration_voice_id, r.assignments_json
    FROM shared_audio_chapters c JOIN book_cast_revisions r ON r.id = c.cast_revision_id AND r.book_id = c.book_id
     AND r.content_version = c.content_version AND r.state = 'published'
    WHERE c.id = ? AND c.book_id = ? AND c.content_version = ? AND c.cast_revision_id = ? AND c.chapter_ordinal = ?
     AND c.reclaimed = 0 AND r.content_hash = ? AND r.analysis_revision_id = ?`)
    .get(storage_chapter_id, book_id, content_version, cast_revision_id, chapter_ordinal, content_hash, analysis);
  if (typeof binding?.expected !== 'string' || typeof binding.assignments_json !== 'string' || !binding.narration_voice_id) return null;
  let expected: unknown;
  let assignments: unknown;
  try {
    expected = JSON.parse(binding.expected);
    assignments = JSON.parse(binding.assignments_json);
  } catch { return null; }
  if (!Array.isArray(expected) || !expected.length || !Array.isArray(assignments)) return null;
  const characterVoices = new Map<string, string | null>();
  for (const assignment of assignments) {
    if (!assignment || typeof assignment.character_id !== 'string' || characterVoices.has(assignment.character_id) ||
        (assignment.voice_id !== null && typeof assignment.voice_id !== 'string')) return null;
    characterVoices.set(assignment.character_id, assignment.voice_id);
  }

  // Completion belongs to the chapter. The book job may still be running or have stopped on a later chapter.
  const jobs = db.prepare(`SELECT j.id FROM audio_jobs j JOIN audio_job_chapters c ON c.job_id = j.id
    WHERE j.book_id = ? AND j.content_version = ? AND j.content_hash = ? AND j.cast_revision_id = ?
      AND j.analysis_revision_id = ? AND j.format = ? AND j.regeneration_json IS NULL
      AND j.diff_id IS NULL AND c.ordinal = ? AND c.content_hash = ? AND c.completed = 1
      AND c.key_version = 1 AND c.plan_revision_id IS NULL AND c.manifest_id IS NULL AND c.target_manifest_id IS NULL`)
    .all(book_id, content_version, content_hash, cast_revision_id, analysis, format, chapter_ordinal, chapter.contentHash);
  const segments = db.prepare(`SELECT position, source, start, end, character_id, completed FROM audio_job_segments
    WHERE job_id = ? AND ordinal = ? ORDER BY position`);
  const stored = db.prepare(`SELECT hash, role_key, actual_voice_id, provider FROM shared_audio_segments
    WHERE id = ? AND chapter_id = ? AND source = ? AND start = ? AND end = ? AND rate = ?`);
  let parts: LegacyPart[] | null = null;
  for (const job of jobs) {
    const rows = segments.all(job.id!, chapter_ordinal);
    if (rows.length !== expected.length) return null;
    const candidate: LegacyPart[] = [];
    for (const [position, { position: recorded, source, start, end, character_id, completed }] of rows.entries()) {
      if (recorded !== position || completed !== 1 || (source !== 'heading' && source !== 'text') ||
          typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || end <= start || (character_id !== null && (typeof character_id !== 'string' || !character_id || source === 'heading'))) return null;
      const text = sourceText(chapter, source);
      if (end > text.length || lowSurrogate.test(text[start]!) || lowSurrogate.test(text[end] ?? '') ||
          !audible.test(text.slice(start, end))) return null;
      const range = { source, start, end } as const;
      const id = segmentId(store.key(manifest, range));
      if (id !== expected[position]) return null;
      // The legacy renderer recorded the narration role for unassigned characters and characters assigned the narrator.
      const speaker = typeof character_id === 'string' ? character_id : null;
      const voice = speaker === null ? null : characterVoices.get(speaker);
      const role = voice && voice !== binding.narration_voice_id ? speaker : null;
      const row = stored.get(id, storage_chapter_id, source, start, end, SHARED_AUDIO_RATE);
      if (typeof row?.hash !== 'string' || row.role_key !== JSON.stringify(role) ||
          (parts && (parts[position]!.character_id !== character_id || parts[position]!.expected_hash !== row.hash))) return null;
      const voice_key = row.actual_voice_id && row.provider ? JSON.stringify([row.actual_voice_id, row.provider]) : null;
      candidate.push({ ...range, character_id: speaker, sentence_start: start, expected_hash: row.hash, voice_key });
    }
    parts ??= candidate;
  }
  return parts;
}

/** Return removable edge padding only when the probe also contains a clear signal. */
function quietEdge(pcm: Buffer, trailing: boolean): number | null {
  let quiet = 0;
  let signal = 0;
  let atEdge = true;
  for (let distance = 0; distance < pcm.length; distance += 2) {
    const amplitude = Math.abs(pcm.readInt16LE(trailing ? pcm.length - distance - 2 : distance));
    // Bound every sample to about -78 dBFS. A single louder sample ends the quiet run.
    if (atEdge && amplitude <= 4) {
      quiet += 2;
      continue;
    }
    atEdge = false;
    // Require at least 1 ms worth of clear samples, so one spike cannot qualify a silent probe.
    if (amplitude >= 64 && ++signal === 24) return Math.max(0, quiet - KEEP_BYTES);
  }
  return null;
}

async function trimLegacyJoin(store: ReadingPlanStore, manifest: Manifest, left: IndexedPart, right: IndexedPart) {
  const end = left.offset + left.length;
  const tailStart = end - Math.min(left.length, PROBE_BYTES);
  const headEnd = right.offset + Math.min(right.length, PROBE_BYTES);
  let tail: Buffer;
  let head: Buffer;
  try {
    tail = await store.audio.readMedia(store.key(manifest, left), left.hash, tailStart, end);
    head = await store.audio.readMedia(store.key(manifest, right), right.hash, right.offset, headEnd);
  } catch {
    return;
  }
  if (tail.length !== end - tailStart || head.length !== headEnd - right.offset) return;
  const tailCut = quietEdge(tail, true);
  const headCut = quietEdge(head, false);
  if (tailCut === null || headCut === null || tailCut + headCut < MIN_SAVING_BYTES) return;
  left.length -= tailCut;
  right.offset += headCut;
  right.length -= headCut;
}

async function adjustLegacyParts(store: ReadingPlanStore, manifest: Manifest, chapter: Chapter,
  ranges: LegacyPart[], parts: IndexedPart[], check: () => void) {
  const { text, title } = chapter;
  const language = getAdminBook(store.db, manifest.book_id)?.language;
  const ends = new Map<number, number>();
  try {
    // With no role or hint inputs, the planner uses the original text's sentence boundaries.
    for (const { sentence_start, end } of compileChapterPlan({ text, title, language }).parts) ends.set(sentence_start, end);
  } catch (error) {
    if (error instanceof ReadingPlanError) return;
    throw error;
  }
  const sentences = [...ends];
  let sentenceIndex = 0;
  for (const [i, part] of parts.entries()) {
    if (part.source !== 'text') continue;
    if (i % 32 === 0) check();
    // A recorded range can start with whitespace or punctuation outside its first spoken sentence.
    const firstWord = part.start + text.slice(part.start, part.end).search(audible);
    while (sentences[sentenceIndex] && sentences[sentenceIndex]![1] <= firstWord) sentenceIndex++;
    const sentence = sentences[sentenceIndex];
    if (!sentence || sentence[0] > firstWord) continue;
    part.sentence_start = sentence[0];

    const previous = parts[i - 1];
    const range = ranges[i]!;
    const previousRange = ranges[i - 1];
    // A 240-character recording can contain several sentences. The seam is inside this
    // sentence when its start precedes the seam, even if the two clips start in different ones.
    if (previous?.source !== 'text' || sentence[0] >= previous.end ||
        previousRange?.character_id !== range.character_id || !range.voice_key || previousRange.voice_key !== range.voice_key ||
        !/^[\p{Zs}\t]*$/u.test(text.slice(previous.end, part.start)) ||
        !LEFT_WORD_EDGE.test(text.slice(previous.start, previous.end)) ||
        !RIGHT_WORD_EDGE.test(text.slice(part.start, part.end))) continue;
    await trimLegacyJoin(store, manifest, previous, part);
  }
}

/** Use exact published plan entries or legacy job evidence, never boundaries inferred from media files. */
export async function indexChapter(store: ReadingPlanStore, manifest: Manifest, source: ReadingRange['source'],
  offset: number, check: () => void) {
  const { book_id, chapter_ordinal } = manifest;
  const plan = store.load(manifest.plan_id);
  const chapter = getChapter(store.db, book_id, chapter_ordinal);
  if (!chapter || chapter.contentHash !== plan.chapter_hash || !sameBase(plan, manifest)) throw new PlanConflict('content_changed');
  const original = sourceText(chapter, source);
  if (offset >= original.length || lowSurrogate.test(original[offset]!)) throw new PlanConflict('invalid_anchor', 400);
  const legacy = plan.origin === 'legacy';
  const recorded = legacy ? legacyParts(store, manifest, plan, chapter) : null;
  const ranges: IndexPart[] | null = legacy ? recorded : plan.parts;
  if (!ranges?.length) return null;
  const through = { heading: 0, text: 0 };
  for (const { source, start, end } of ranges) {
    const text = sourceText(chapter, source);
    if (start < through[source] || end <= start || end > text.length ||
        (source === 'heading' && through.text) || audible.test(text.slice(through[source], start))) return null;
    through[source] = end;
  }
  if (audible.test(chapter.text.slice(through.text)) ||
      ((legacy || through.heading) && audible.test(chapter.title.slice(through.heading)))) return null;
  const match = ranges.findIndex(p => p.source === source && p.end > offset);
  // A page or sentence anchor may be inside an existing recording. Replay that clip
  // from its known sample boundary rather than skipping words or synthesizing a suffix.
  if (match < 0) return null;

  const indexed: IndexedPart[] = [];
  for (const part of ranges) {
    const { source, start, end, sentence_start, expected_hash } = part;
    if (indexed.length % 32 === 0) check();
    const media = await store.audio.indexMedia(store.key(manifest, part));
    if (!media || !media.length || (expected_hash !== undefined && expected_hash !== media.hash)) return null;
    indexed.push({ index: indexed.length, source, start, end, sentence_start, ...media,
      ...(part.pause_after_ms && { pause_after_ms: part.pause_after_ms }) });
  }
  if (recorded) {
    await adjustLegacyParts(store, manifest, chapter, recorded, indexed, check);
    // The index and optional edge reads can yield while the legacy rows are being replaced.
    if (JSON.stringify(recorded) !== JSON.stringify(legacyParts(store, manifest, plan, chapter))) return null;
  }
  const parts: MediaPart[] = [];
  let samples = 0;
  for (const part of indexed) {
    const next = samples + part.length / 2 + (part.pause_after_ms ?? 0) * BYTES_PER_MS / 2;
    if (next * 2 + 36 > 0xffffffff) return null;
    parts.push({ ...part, start_sample: samples, end_sample: next });
    samples = next;
  }
  return { parts, start: parts[match]!.start_sample };
}

export function publicPart({ index, source, start, end, sentence_start, start_sample, end_sample }: MediaPart) {
  return { index, source, start, end, sentence_start, start_sample, end_sample };
}

type Interval = [number, number];
export function mergeIntervals(previous: Interval[], incoming: Interval[]): Interval[] {
  const merged: Interval[] = [];
  for (const [from, to] of [...previous, ...incoming].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}
