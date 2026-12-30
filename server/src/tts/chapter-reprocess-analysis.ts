import type { DatabaseSync } from 'node:sqlite';
import { activeChapter } from '../analysis/chapter-heads.ts';
import { readingHintRows, type ReadingChunk } from '../analysis/reading-hints.ts';
import type { Chapter } from '../types.ts';
import type { ReadingPlanDiffs } from './reading-plan-diff.ts';
import { PlanConflict } from './reading-plan-store.ts';

// Only retain offsets and canonical speaker IDs across the asynchronous analysis.
export function previousSpeakers(diffs: ReadingPlanDiffs, chapter: Chapter, plan?: string) {
  const analysis = diffs.store.ai.getCastAnalysis(chapter.bookId);
  if (!analysis?.completedChapterIds.includes(chapter.id)) return [];
  const dialogue = diffs.cast.chapterDialogue(chapter.bookId, chapter.id, plan);
  // Older sessions may still resolve against a plan compiled before per-chapter
  // revisions existed. Pin its original speakers before the executor moves the head.
  const base = diffs.store.base(chapter.bookId, chapter.ordinal);
  if (plan && !diffs.store.revisionId(plan) && !diffs.store.latestRevisionId(base, analysis.id) &&
      diffs.store.load(plan).analysis_revision_id === analysis.id) {
    const prior = diffs.store.saveRevision(base, analysis.id, dialogue, []);
    diffs.db.prepare('INSERT INTO tts_plan_chapter_revisions VALUES(?,?)').run(plan, prior);
  }
  return dialogue.map(line => [`${line.start}:${line.end}`, line.characterId]);
}

// A satisfied target may share another job's result. A completed job alone does
// not authorize using an older publication or a newer, unrelated chapter head.
export function analysisSource(db: DatabaseSync, child: string, chapter: Chapter) {
  const target = db.prepare(`SELECT coalesce(c.reused_from_job_id,c.job_id) AS producer
    FROM ai_analysis_chapters c JOIN ai_analysis_jobs j ON j.id=c.job_id
    WHERE j.targeted=1 AND j.book_id=? AND c.job_id=? AND c.chapter_id=? AND c.ordinal=? AND c.content_hash=?
      AND c.candidate_json IS NOT NULL AND (c.after_dispatch IS NULL OR c.dispatch_no>c.after_dispatch)`)
    .get(chapter.bookId, child, chapter.id, chapter.ordinal, chapter.contentHash);
  const active = activeChapter(db, chapter.bookId, chapter.id);
  if (!active || active.job_id !== target?.producer) throw new PlanConflict('revision_conflict');
  return active.job_id;
}

// Audio-only can follow a standalone rebuild. Compile the current chapter instead
// of selecting the previous manifest's plan. Preview runs inside a rollback savepoint.
export function audioRevision(diffs: ReadingPlanDiffs, chapter: Chapter, source: string | null, latest: string | null) {
  if (!source || !diffs.db.prepare(`SELECT 1 FROM ai_analysis_jobs WHERE id=? AND targeted=1 AND scope_mode='rebuild'`).get(source))
    return latest;
  if (latest && diffs.db.prepare(`SELECT 1 FROM tts_reprocess_chapters WHERE revision_id=? AND source_job_id=?`)
      .get(latest, source)) return latest;
  return captureAnalysis(diffs, chapter, source, source, null).revision;
}

export function captureAnalysis(diffs: ReadingPlanDiffs, chapter: Chapter, source: string, child: string, previous: string | null) {
  const { db, store } = diffs;
  const analysis = store.ai.getCastAnalysis(chapter.bookId);
  if (!analysis?.completedChapterIds.includes(chapter.id)) throw new PlanConflict('chapter_analysis_pending');
  const dialogue = analysis.read().dialogue.filter(line => line.chapterId === chapter.id);
  const original = new Map<string, string | null>(JSON.parse(previous ?? '[]'));
  let added = 0, reassigned = 0, unresolved = 0;
  for (const line of dialogue) {
    const span = `${line.start}:${line.end}`;
    if (!original.has(span)) added++;
    else if (original.get(span) !== line.characterId) reassigned++;
    if (!line.characterId) unresolved++;
  }
  const usage = db.prepare(`SELECT coalesce(sum(calls),0) calls,coalesce(sum(input_tokens),0) input_tokens,
    coalesce(sum(output_tokens),0) output_tokens,coalesce(sum(total_tokens),0) total_tokens
    FROM ai_analysis_usage WHERE job_id=? AND chapter_id=?`).get(child, chapter.id);
  const base = store.base(chapter.bookId, chapter.ordinal);
  const reading = readingHintRows(db, base, { ...chapter, content_hash: chapter.contentHash }, analysis.id)
    .filter(row => row.task_kind === 'analysis' && row.job_id === source)
    .map(row => JSON.parse(row.hints_json) as ReadingChunk);
  const revision = store.saveRevision(base, analysis.id, dialogue, reading);
  return { revision, usage, changes: { added, reassigned, unresolved } };
}
