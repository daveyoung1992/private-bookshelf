import type { DatabaseSync } from 'node:sqlite';
import { getBookContentIdentity, withImmediateTransaction } from '../db.ts';
import { activeAudioChapterId, audioTableExists } from './audio-identity.ts';
import { BookCastError, type BookCast, type BookCastAdminDto, type BookCastSource } from './book-cast.ts';
import type { ManagedTtsSettings } from './managed-settings.ts';

const pageSize = 50;
export function adminChapterTitle(title: string, ordinal: number): string {
  return title.trim() ? title : `第 ${ordinal} 章`;
}

const normalizeTitle = (title: string) => title.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();

/** Admin media remains readable even when the published cast's analysis is stale. */
export function adminAudioCastRevision(db: DatabaseSync, cast: Pick<BookCast, 'publishedToken'>, bookId: string, version: number): string | null {
  const token = cast.publishedToken(bookId);
  if (token?.content_version === version) return token.cast_revision_id;
  if (!audioTableExists(db, 'book_cast_revisions')) return null;
  return db.prepare(`SELECT id FROM book_cast_revisions WHERE book_id=? AND content_version=? AND state='published'`)
    .get(bookId, version)?.id as string | undefined ?? null;
}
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
function inventory(db: DatabaseSync) {
  db.function('pbs_admin_chapter_title', { deterministic: true }, (title, ordinal) => adminChapterTitle(String(title ?? ''), Number(ordinal)));
  const active = activeAudioChapterId(db, '$book', '$version', '$revision', 'c.ordinal');
  const entries = audioTableExists(db, 'tts_audio_manifests') && audioTableExists(db, 'tts_manifest_entries');
  const taskManifest = entries && db.prepare('PRAGMA table_info(audio_job_chapters)').all().some(({ name }) => name === 'manifest_id');
  const legacy = 'json_array($book, CAST($version AS INTEGER), $revision, c.ordinal)';
  return `WITH targets AS MATERIALIZED (
    SELECT c.ordinal AS chapter_ordinal, pbs_admin_chapter_title(c.title, c.ordinal) AS title, ${active} AS target_id, ${legacy} AS legacy_id
    FROM chapters c WHERE c.book_id = $book
  ), refs AS MATERIALIZED (
    SELECT t.chapter_ordinal, s.id, s.hash, s.bytes FROM targets t JOIN shared_audio_segments s ON s.chapter_id = t.target_id
    ${entries ? `WHERE t.target_id = t.legacy_id OR EXISTS (
      SELECT 1 FROM tts_audio_manifests m JOIN tts_manifest_entries e ON e.manifest_id = m.id
      WHERE m.storage_chapter_id = t.target_id AND e.source = s.source AND e.start = s.start AND e.end = s.end
        AND e.state = 'ready' AND e.object_hash = s.hash)` : ''}
  ), failures AS (
    SELECT task.ordinal, json_group_array(json_object('id', j.id, 'error', j.error) ORDER BY j.rowid DESC) AS failed_jobs
    FROM audio_jobs j JOIN audio_job_chapters task ON task.job_id = j.id
      AND task.ordinal = (SELECT min(p.ordinal) FROM audio_job_chapters p WHERE p.job_id = j.id AND p.completed = 0)
    JOIN targets t ON t.chapter_ordinal = task.ordinal
    ${taskManifest ? 'LEFT JOIN tts_audio_manifests m ON m.storage_chapter_id = t.target_id' : ''}
    WHERE j.book_id = $book AND j.content_version = $version AND j.cast_revision_id = $revision
      AND j.status = 'failed' AND task.completed = 0
      AND ${taskManifest ? 'CASE WHEN t.target_id = t.legacy_id THEN task.manifest_id IS NULL ELSE task.manifest_id = m.id END'
        : 't.target_id = t.legacy_id'}
    GROUP BY task.ordinal
  ), inventory AS (
    SELECT t.chapter_ordinal, t.title, t.target_id, ${entries ? 'm.id' : 'NULL'} AS manifest_id,
      f.failed_jobs, a.expected, ${audioTableExists(db, 'shared_audio_reclaims') ? `
      (coalesce(a.reclaimed,0) OR EXISTS (SELECT 1 FROM shared_audio_reclaims r WHERE r.book_id=$book
        AND r.content_version=$version AND r.chapter_ordinal=t.chapter_ordinal))` : 'a.reclaimed'} AS reclaimed,
      ${entries ? `CASE WHEN t.target_id <> t.legacy_id THEN (
        SELECT count(*) FROM tts_manifest_entries e WHERE e.manifest_id = m.id
      ) ELSE json_array_length(a.expected) END` : 'json_array_length(a.expected)'} AS expected_segments,
      (SELECT count(*) FROM refs s WHERE s.chapter_ordinal = t.chapter_ordinal) AS segments
    FROM targets t LEFT JOIN shared_audio_chapters a ON a.id = t.target_id
    LEFT JOIN failures f ON f.ordinal = t.chapter_ordinal
    ${entries ? 'LEFT JOIN tts_audio_manifests m ON m.storage_chapter_id = t.target_id' : ''}
  ), classified AS (
    SELECT *, CASE
      WHEN segments = 0 AND reclaimed THEN 'reclaimed'
      WHEN expected IS NOT NULL AND json_array_length(expected) = expected_segments AND NOT EXISTS (
        SELECT 1 FROM json_each(expected) e WHERE NOT EXISTS (
          SELECT 1 FROM refs s WHERE s.id = e.value AND s.chapter_ordinal = inventory.chapter_ordinal
        )
      ) THEN 'complete'
      WHEN failed_jobs IS NOT NULL THEN 'failed'
      WHEN segments > 0 THEN 'partial'
      ELSE 'empty' END AS status FROM inventory
  )`;
}

export type AdminChapterAudio = Omit<AudioRow, 'bytes'> & {
  target_id: string | null; manifest_id: string | null; failed_jobs: string | null;
};

/** Internal index snapshot. The caller owns the read transaction and projects public fields. */
export function readAdminChapterAudio(db: DatabaseSync, bookId: string, version: number, revision: string | null) {
  return db.prepare(`${inventory(db)} SELECT chapter_ordinal, title, status, segments, expected_segments,
    target_id, manifest_id, failed_jobs FROM classified ORDER BY chapter_ordinal`)
    .all({ $book: bookId, $version: version, $revision: revision }) as AdminChapterAudio[];
}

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
  const active = activeAudioChapterId(db, 'c.book_id', 'c.content_version', 'c.cast_revision_id', 'c.chapter_ordinal');
  const legacy = 'c.id = json_array(c.book_id, c.content_version, c.cast_revision_id, c.chapter_ordinal)';
  const entries = audioTableExists(db, 'tts_audio_manifests') && audioTableExists(db, 'tts_manifest_entries');
  const rows = db.prepare(`SELECT c.chapter_ordinal, s.source, s.start, s.end, s.actual_voice_id,
    (${legacy}) AS legacy, ${entries ? 'e.character_id' : 'NULL'} AS character_id
    FROM shared_audio_chapters c JOIN shared_audio_segments s ON s.chapter_id = c.id
    ${entries ? `LEFT JOIN tts_audio_manifests m ON m.storage_chapter_id = c.id
      LEFT JOIN tts_manifest_entries e ON e.manifest_id = m.id AND e.source = s.source AND e.start = s.start AND e.end = s.end
        AND e.state = 'ready' AND e.object_hash = s.hash` : ''}
    WHERE c.book_id = ? AND c.content_version = ? AND c.cast_revision_id = ? AND c.id = ${active}
      AND s.inherited = 1 AND s.actual_voice_id IS NOT NULL ${entries ? `AND (${legacy} OR e.manifest_id IS NOT NULL)` : ''}`)
    .iterate(data.book_id, data.content_version, published.id) as Iterable<{
      chapter_ordinal: number; source: BookCastSource; start: number; end: number; actual_voice_id: string;
      legacy: number; character_id: string | null;
    }>;
  let match: ReturnType<typeof casts.regenerationMatcher> | undefined;
  const outdated = new Set<string | null>();
  for (const { actual_voice_id, legacy, character_id, ...segment } of rows) {
    if (legacy) match ??= casts.regenerationMatcher({ book_id: data.book_id, content_version: data.content_version,
      cast_revision_id: published.id, analysis_revision_id: published.analysis_revision_id });
    for (const role of legacy ? match!(segment) : [character_id]) {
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
  const rawLimit = query.get('per_page') ?? String(pageSize);
  const page = Number(rawPage);
  const limit = Number(rawLimit);
  const search = normalizeTitle(query.get('q') ?? '');
  if (!/^[1-9]\d{0,6}$/u.test(rawPage) || !/^[1-9]\d{0,2}$/u.test(rawLimit) || limit > 100 ||
      search.length > 300 || (status && !statuses.has(status))) throw new BookCastError('invalid_cast', 400);
  db.function('pbs_admin_title_search', { deterministic: true }, title => normalizeTitle(String(title)));

  return withImmediateTransaction(db, () => {
    const identity = getBookContentIdentity(db, bookId);
    if (!identity) throw new BookCastError('book_not_found', 404);
    const revision = adminAudioCastRevision(db, cast, bookId, identity.content_version);
    const binding = { $book: bookId, $version: identity.content_version, $revision: revision, $status: status, $q: search };
    const chapters = inventory(db);
    const filter = `($status IS NULL OR status = $status) AND instr(pbs_admin_title_search(title), $q) > 0`;
    const count = db.prepare(`${chapters} SELECT count(*) AS total, count(*) FILTER (WHERE ${filter}) AS filtered
      FROM classified`).get(binding) as { total: number; filtered: number };
    const rows = db.prepare(`${chapters} SELECT chapter_ordinal, title, status, segments,
      expected_segments, coalesce((SELECT sum(bytes) FROM (
        SELECT max(bytes) AS bytes FROM refs s WHERE s.chapter_ordinal = classified.chapter_ordinal GROUP BY s.hash
      )), 0) AS bytes FROM classified WHERE ${filter}
      ORDER BY chapter_ordinal LIMIT $limit OFFSET $offset`).all({ ...binding, $limit: limit, $offset: (page - 1) * limit }) as AudioRow[];
    return { content_version: identity.content_version, analysis_base: `${identity.content_version}:${identity.content_hash}`, cast_revision_id: revision,
      total_chapters: count.total, filtered_total: count.filtered, page, per_page: limit, chapters: rows };
  });
}
