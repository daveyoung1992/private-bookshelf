import { getChapter } from '../db.ts';
import type { Chapter } from '../types.ts';
import { pageParts, resolveExactPart, type ReadingRange, type ReadingPart } from './reading-plan.ts';
import {
  atomic,
  keyOf,
  PlanConflict,
  sourceText,
  type ReadingPlanStore,
  type PlanTarget,
} from './reading-plan-store.ts';

const LIFETIME = 6 * 60_000;
const audible = /[\p{L}\p{N}\p{S}]/u;
type Binding = { bookId: string; userId: string; playbackId: string; ordinal: number; mode: 'cast' | 'single' };
type Claim = { plan_revision_id?: unknown; manifest_id?: unknown };
type SessionRow = {
  chapter_ordinal: number;
  content_version: number;
  plan_id: string;
  manifest_id: string | null;
  cast_revision_id: string | null;
  protocol: number;
  temporary_ranges_json: string;
  expires: number;
};
const sessionKey = 'book_id=? AND user_id=? AND playback_id=? AND mode=?';
const args = (b: Binding) => [b.bookId, b.userId, b.playbackId.toLowerCase(), b.mode] as const;
const invalid = () => new PlanConflict('invalid_anchor', 400);

/** Never extend a partial highlighter range over other audible text. */
function clip(part: ReadingPart, r: ReadingRange, text: string): ReadingPart | undefined {
  if (part.source !== r.source || part.end <= r.start || part.start >= r.end) return;
  const start = part.start < r.start && audible.test(text.slice(part.start, r.start)) ? r.start : part.start;
  const end = part.end > r.end && audible.test(text.slice(r.end, part.end)) ? r.end : part.end;
  if (!audible.test(text.slice(start, end))) return;
  if (start === part.start && end === part.end) return part;
  const marks = part.pronunciations.filter((m) => m.start < end && m.end > start);
  if (marks.some((m) => m.start < start || m.end > end)) throw invalid();
  const clipped = { ...part, start, end, pronunciations: marks };
  if (end !== part.end) delete clipped.pause_after_ms;
  return clipped;
}
function validText(chapter: Chapter, r: ReadingRange) {
  const text = sourceText(chapter, r.source);
  if (
    !Number.isSafeInteger(r.start) ||
    !Number.isSafeInteger(r.end) ||
    r.start < 0 ||
    r.end <= r.start ||
    r.end > text.length
  )
    throw invalid();
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text);
  for (const index of [r.start, r.end])
    if (index !== text.length && segments.containing(index)?.index !== index) throw invalid();
  return text;
}

export class ReadingSessions {
  readonly store: ReadingPlanStore;
  constructor(store: ReadingPlanStore) {
    this.store = store;
  }

  private row(b: Binding) {
    return this.store.db.prepare(`SELECT * FROM tts_plan_sessions WHERE ${sessionKey}`).get(...args(b)) as
      | SessionRow
      | undefined;
  }
  private get(b: Binding, claim: Claim, castId?: string, opening = false): SessionRow | undefined {
    const row = this.row(b);
    const supplied = claim.plan_revision_id !== undefined || claim.manifest_id !== undefined;
    if (!row || row.chapter_ordinal !== b.ordinal) {
      if (supplied || !opening) throw new PlanConflict();
      return;
    }
    if (row.expires <= Date.now()) throw new PlanConflict();
    if (castId && castId !== row.cast_revision_id) throw new PlanConflict('cast_changed');
    if (
      supplied &&
      (claim.plan_revision_id !== row.plan_id || (b.mode === 'cast' && claim.manifest_id !== row.manifest_id))
    )
      throw new PlanConflict();
    if (!opening && row.protocol === 1 && !supplied) throw new PlanConflict();
    if (row.protocol === 0 && supplied) throw new PlanConflict();
    return row;
  }
  private target(b: Binding, row: SessionRow): PlanTarget {
    return this.store.pinned(b.bookId, b.ordinal, row.plan_id, row.manifest_id, row.cast_revision_id ?? undefined);
  }
  open(
    b: Binding,
    range: ReadingRange,
    claim: Claim,
    modern: boolean,
    cast?: { id: string; cacheable: boolean; analysisId: string },
  ) {
    const { store } = this;
    const chapter = getChapter(store.db, b.bookId, b.ordinal);
    if (!chapter) throw new PlanConflict('chapter_not_found', 404);
    const text = validText(chapter, range);
    const old = this.get(b, claim, cast?.id, true);
    if (old && old.protocol !== Number(modern)) throw new PlanConflict();
    const target = old
      ? this.target(b, old)
      : store.ensureCurrent(
          b.bookId,
          b.ordinal,
          cast?.cacheable ? cast.id : undefined,
          cast?.cacheable ? cast.analysisId : undefined,
        );
    const { plan, manifest } = target;
    if (plan.chapter_hash !== chapter.contentHash) throw new PlanConflict('content_changed');
    const candidates = plan.parts.flatMap((part) => clip(part, range, text) ?? []);
    const page = pageParts(
      { parts: candidates },
      { source: range.source, start: candidates[0]?.start ?? range.start, end: candidates.at(-1)?.end ?? range.end },
    );
    const temporary = page.parts.filter((p) => !resolveExactPart(plan, p)).map(keyOf);
    const previous: string[][] = old ? JSON.parse(old.temporary_ranges_json) : [];
    const next = JSON.stringify([temporary, ...previous.slice(0, 1)]);
    if (b.playbackId)
      atomic(store.db, () => {
        const current = this.row(b);
        if (old && (current?.plan_id !== old.plan_id || current.manifest_id !== old.manifest_id))
          throw new PlanConflict();
        if (manifest && !old && store.active(plan, manifest.cast_revision_id)?.id !== manifest.id)
          throw new PlanConflict();
        store.db
          .prepare(`INSERT INTO tts_plan_sessions(book_id,user_id,playback_id,mode,protocol,chapter_ordinal,
        content_version,plan_id,manifest_id,cast_revision_id,temporary_ranges_json,expires)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(book_id,user_id,playback_id,mode) DO UPDATE SET
        protocol=excluded.protocol,chapter_ordinal=excluded.chapter_ordinal,content_version=excluded.content_version,
        plan_id=excluded.plan_id,manifest_id=excluded.manifest_id,cast_revision_id=excluded.cast_revision_id,
        temporary_ranges_json=excluded.temporary_ranges_json,expires=excluded.expires`)
          .run(
            ...args(b),
            Number(modern),
            b.ordinal,
            plan.content_version,
            plan.id,
            manifest?.id ?? null,
            cast?.id ?? null,
            next,
            Date.now() + LIFETIME,
          );
      });
    return { ...target, ...page };
  }
  check(b: Binding, claim: Claim, castId?: string) {
    const row = this.get(b, claim, castId)!;
    if (b.mode === 'cast' && row.protocol === 1) {
      const lease = this.store.db
        .prepare(`SELECT 1 FROM book_cast_reader_leases WHERE book_id=? AND user_id=? AND playback_id=?
        AND chapter_ordinal=? AND cast_revision_id=? AND expires_at>? AND state<>'completed'`)
        .get(b.bookId, b.userId, b.playbackId.toLowerCase(), b.ordinal, castId!, Date.now());
      if (!lease) throw new PlanConflict();
    }
    return row;
  }
  resolve(
    b: Binding,
    range: ReadingRange,
    claim: Claim,
    cast?: { id: string; cacheable: boolean; analysisId: string },
  ) {
    const old = this.row(b);
    const implicit = !!cast && !old && claim.plan_revision_id === undefined && claim.manifest_id === undefined;
    const row = implicit ? undefined : this.check(b, claim, cast?.id);
    const target = row
      ? this.target(b, row)
      : this.store.ensureCurrent(
          b.bookId,
          b.ordinal,
          cast?.cacheable ? cast.id : undefined,
          cast?.cacheable ? cast.analysisId : undefined,
        );
    const { plan } = target;
    if (plan.origin === 'legacy') return { ...target, part: undefined, temporary: false };
    const exact = resolveExactPart(plan, range);
    let part: ReadingPart | undefined = exact;
    if (!part) {
      if (row?.protocol === 1 && !JSON.parse(row.temporary_ranges_json).flat().includes(keyOf(range))) throw invalid();
      const chapter = getChapter(this.store.db, b.bookId, b.ordinal)!;
      const text = validText(chapter, range);
      const original = plan.parts.find(
        (p) => p.source === range.source && p.start <= range.start && p.end >= range.end,
      );
      if (original) part = clip(original, range, text);
      if (!part && row?.protocol === 1) throw invalid();
    }
    if (row && b.mode === 'single')
      this.store.db
        .prepare(`UPDATE tts_plan_sessions SET expires=? WHERE ${sessionKey}`)
        .run(Date.now() + LIFETIME, ...args(b));
    return { ...target, part, temporary: !exact };
  }
  activity(b: Binding, claim: Claim, castId: string, state: string) {
    if (!this.row(b) && claim.plan_revision_id === undefined && claim.manifest_id === undefined) return;
    const row = this.check(b, claim, castId);
    const db = this.store.db;
    if (state === 'completed' || state === 'ended') {
      db.prepare(`DELETE FROM tts_plan_sessions WHERE ${sessionKey}`).run(...args(b));
    } else {
      db.prepare(`UPDATE tts_plan_sessions SET expires=? WHERE ${sessionKey}`).run(
        state === 'paused' ? Math.min(row.expires, Date.now() + 300_000) : Date.now() + LIFETIME,
        ...args(b),
      );
    }
  }
}
