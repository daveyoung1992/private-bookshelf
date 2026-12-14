import type { DatabaseSync } from 'node:sqlite';
import { getBookContentIdentity, withImmediateTransaction } from '../db.ts';
import { BookCastError, type BookCast, type BookCastAdminDto, type BookCastSource } from './book-cast.ts';
import type { ManagedTtsSettings } from './managed-settings.ts';

const pageSize = 50;
const statuses = new Set(['empty', 'partial', 'complete', 'reclaimed', 'failed']);
type AudioState = 'empty' | 'partial' | 'complete' | 'reclaimed' | 'failed';
type AudioRow = {
  chapter_ordinal: number;
  title: string;
  status: AudioState;
  segments: number;
  expected_segments: number | null;
  bytes: number;
};

// The inventory reads only the requested publication's reference index. The reader still
// checks object files and access before serving audio.
const chapters = `WITH inventory AS (
  SELECT c.ordinal AS chapter_ordinal, c.title, a.id AS audio_id, a.expected, a.reclaimed,
    (SELECT count(*) FROM shared_audio_segments s WHERE s.chapter_id = a.id) AS segments,
    EXISTS (SELECT 1 FROM audio_jobs j JOIN audio_job_chapters task ON task.job_id = j.id
      WHERE j.book_id = $book AND j.content_version = $version AND j.cast_revision_id = $revision
        AND j.status = 'failed' AND task.ordinal = c.ordinal AND task.completed = 0
        AND task.ordinal = (SELECT min(p.ordinal) FROM audio_job_chapters p WHERE p.job_id = j.id AND p.completed = 0)) AS failed
  FROM chapters c LEFT JOIN shared_audio_chapters a
    ON a.book_id = $book AND a.content_version = $version AND a.cast_revision_id = $revision AND a.chapter_ordinal = c.ordinal
  WHERE c.book_id = $book
), classified AS (
  SELECT *, CASE
    WHEN expected IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM json_each(expected) e WHERE NOT EXISTS (
        SELECT 1 FROM shared_audio_segments s WHERE s.id = e.value AND s.chapter_id = inventory.audio_id
      )
    ) THEN 'complete'
    WHEN failed THEN 'failed'
    WHEN segments > 0 THEN 'partial'
    WHEN reclaimed THEN 'reclaimed'
    ELSE 'empty' END AS status FROM inventory
)`;

export function withAudioBindingStatus(db: DatabaseSync, casts: Pick<BookCast, 'regenerationMatcher'>,
  settings: Pick<ManagedTtsSettings, 'getRoutingGroup'>, data: BookCastAdminDto) {
  const published = data.published;
  if (!published || published.stale_reason !== null) return { ...data, outdated_voice_roles: [] };
  const current = new Map<string | null, Set<string>>();
  function accept(role: string | null, voiceId: string) {
    const group = settings.getRoutingGroup(voiceId);
    current.set(role, new Set(group ? group.members.map(({ voiceId: member }) => member) : [voiceId]));
  }
  const assignments = new Map(published.assignments.map(({ character_id, voice_id }) => [character_id, voice_id]));
  accept(null, published.narration_voice_id);
  for (const { id } of data.characters) accept(id, assignments.get(id) ?? published.narration_voice_id);
  const rows = db.prepare(`SELECT c.chapter_ordinal, s.source, s.start, s.end, s.actual_voice_id
    FROM shared_audio_chapters c JOIN shared_audio_segments s ON s.chapter_id = c.id
    WHERE c.book_id = ? AND c.content_version = ? AND c.cast_revision_id = ? AND s.inherited = 1 AND s.actual_voice_id IS NOT NULL`)
    .iterate(data.book_id, data.content_version, published.id) as Iterable<{
      chapter_ordinal: number; source: BookCastSource; start: number; end: number; actual_voice_id: string;
    }>;
  let match: ReturnType<typeof casts.regenerationMatcher> | undefined;
  const outdated = new Set<string | null>();
  for (const { actual_voice_id, ...segment } of rows) {
    match ??= casts.regenerationMatcher({ book_id: data.book_id, content_version: data.content_version,
      cast_revision_id: published.id, analysis_revision_id: published.analysis_revision_id });
    for (const role of match(segment)) {
      const accepted = current.get(role);
      if (accepted && !accepted.has(actual_voice_id)) outdated.add(role);
    }
    if (outdated.size === current.size) break;
  }
  return { ...data, outdated_voice_roles: [...outdated] };
}

export function listAdminBookAudio(db: DatabaseSync, cast: Pick<BookCast, 'publishedToken'>, bookId: string, query: URLSearchParams) {
  const rawPage = query.get('page') ?? '1';
  const status = query.get('status') || null;
  const page = Number(rawPage);
  if (!/^[1-9]\d{0,6}$/u.test(rawPage) || (status && !statuses.has(status))) throw new BookCastError('invalid_cast', 400);

  return withImmediateTransaction(db, () => {
    const identity = getBookContentIdentity(db, bookId);
    if (!identity) throw new BookCastError('book_not_found', 404);
    const token = cast.publishedToken(bookId);
    const binding = { $book: bookId, $version: identity.content_version, $revision: token?.cast_revision_id ?? null, $status: status };
    const count = db.prepare(`${chapters} SELECT count(*) AS total, count(*) FILTER (WHERE $status IS NULL OR status = $status) AS filtered
      FROM classified`).get(binding) as { total: number; filtered: number };
    const rows = db.prepare(`${chapters} SELECT chapter_ordinal, title, status, segments,
      json_array_length(expected) AS expected_segments, coalesce((SELECT sum(bytes) FROM (
        SELECT max(bytes) AS bytes FROM shared_audio_segments s WHERE s.chapter_id = classified.audio_id GROUP BY s.hash
      )), 0) AS bytes FROM classified WHERE $status IS NULL OR status = $status
      ORDER BY chapter_ordinal LIMIT $limit OFFSET $offset`).all({ ...binding, $limit: pageSize, $offset: (page - 1) * pageSize }) as AudioRow[];
    return { content_version: identity.content_version, cast_revision_id: token?.cast_revision_id ?? null,
      total_chapters: count.total, filtered_total: count.filtered, page, per_page: pageSize, chapters: rows };
  });
}
