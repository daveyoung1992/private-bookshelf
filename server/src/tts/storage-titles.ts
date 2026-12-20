import type { DatabaseSync } from 'node:sqlite';

type Row = Record<string, unknown>;
type ChapterRef = { book_id: string; chapter_ordinal: number; content_version: number };

const sections = ['candidates', 'protected', 'reclaimed'] as const;
const key = ({ book_id, chapter_ordinal, content_version }: ChapterRef) =>
  JSON.stringify([book_id, chapter_ordinal, content_version]);

function object(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function chapterRows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(object) : [];
}

function reference(row: Row): ChapterRef | null {
  return typeof row.book_id === 'string' && Number.isSafeInteger(row.chapter_ordinal) &&
      Number.isSafeInteger(row.content_version)
    ? { book_id: row.book_id, chapter_ordinal: Number(row.chapter_ordinal), content_version: Number(row.content_version) }
    : null;
}

/**
 * Add display-only chapter titles to SharedAudio cleanup previews and results.
 * Internal content/cast revisions and ordinals remain untouched for request identity.
 */
export function withAudioStorageTitles<T>(db: DatabaseSync, report: T): T {
  if (!object(report)) return report;
  const usage = object(report.usage) ? report.usage : null;
  const groups = [
    ...sections.map((name) => chapterRows(report[name])),
    chapterRows(usage?.chapters),
  ];
  const wanted = new Map<string, ChapterRef>();
  for (const rows of groups) {
    for (const row of rows) {
      const ref = reference(row);
      if (ref) wanted.set(key(ref), ref);
    }
  }

  const titles = new Map<string, string>();
  const storageTables = db.prepare(`SELECT COUNT(*) AS count FROM sqlite_schema
    WHERE type='table' AND name IN ('books','chapters')`).get() as Row;
  if (wanted.size && Number(storageTables.count) === 2) {
    const refs = [...wanted.values()];
    // Keep well below SQLite's host-parameter limit; row values avoid one query per chapter.
    for (let offset = 0; offset < refs.length; offset += 200) {
      const chunk = refs.slice(offset, offset + 200);
      const placeholders = chunk.map(() => '(?,?)').join(',');
      const values = chunk.flatMap((ref) => [ref.book_id, ref.chapter_ordinal]);
      const rows = db.prepare(`SELECT c.book_id,c.ordinal,c.title,b.content_version AS current_content_version
        FROM chapters c JOIN books b ON b.id=c.book_id
        WHERE (c.book_id,c.ordinal) IN (VALUES ${placeholders})`).all(...values) as Row[];
      for (const row of rows) {
        const wantedRef = wanted.get(JSON.stringify([row.book_id, row.ordinal, row.current_content_version]));
        // Historical audio must not borrow a same-ordinal title from replaced content.
        if (wantedRef && Number(row.current_content_version) === wantedRef.content_version &&
            typeof row.title === 'string' && row.title.trim()) titles.set(key(wantedRef), row.title);
      }
    }
  }

  const enrich = (rows: Row[]) => rows.map((row) => {
    const ref = reference(row);
    return { ...row, chapter_title: ref ? titles.get(key(ref)) ?? '' : '' };
  });
  const result: Row = { ...report };
  for (const name of sections) {
    if (Array.isArray(report[name])) result[name] = enrich(chapterRows(report[name]));
  }
  if (usage && Array.isArray(usage.chapters)) {
    result.usage = { ...usage, chapters: enrich(chapterRows(usage.chapters)) };
  }
  return result as T;
}
