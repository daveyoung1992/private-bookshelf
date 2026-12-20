import type { DatabaseSync } from 'node:sqlite';
import { AdminInputError } from './admin.ts';
import { withReadTransaction } from './db.ts';
import { documentExtension } from './import-staging.ts';

function bookFormat(filename: string) {
  return /\.txt$/i.test(filename) ? 'TXT' : documentExtension(filename)?.toUpperCase() ?? null;
}

type LibraryRow = {
  id: string; title: string; author: string; summary: string; language: string; tags: string;
  age_min: number | null; has_cover: number; category_id: string | null; category_name: string | null;
  created_at: string; updated_at: string; enabled: number; format: string | null;
  content_version: number; content_hash: string; chapter_count: number;
};

/** Management view only. The HTTP caller must require an administrator first. */
export function listAdminLibrary(db: DatabaseSync, query: URLSearchParams) {
  const rawPage = query.get('page') ?? '1';
  const rawSize = query.get('per_page') ?? '32';
  const page = Number(rawPage);
  const perPage = Number(rawSize);
  const id = query.get('id');
  const q = (query.get('q') ?? '').trim();
  const status = query.get('status');
  const category = query.get('category');
  const age = query.get('age');
  const format = query.get('format')?.toUpperCase();
  if (!/^[1-9]\d{0,6}$/u.test(rawPage) || !/^[1-9]\d{0,2}$/u.test(rawSize) || perPage > 100 ||
      (id !== null && (!id.trim() || id.length > 200 || query.getAll('id').length !== 1)) ||
      q.length > 300 || (category && category.length > 100) ||
      (status && status !== 'listed' && status !== 'unlisted') ||
      (age && age !== 'unknown' && (!/^(0|[1-9]\d{0,2})$/u.test(age) || Number(age) > 120)) ||
      (format && bookFormat(`book.${format}`) !== format)) {
    throw new AdminInputError('invalid library query');
  }

  // SQLite lower() is ASCII-only. Keep literal substring matching even for '%' and '_'.
  db.function('pbs_library_lower', { deterministic: true }, (value) => String(value).toLowerCase());
  db.function('pbs_library_format', { deterministic: true }, (name) => bookFormat(String(name ?? '')));
  const filters: string[] = [];
  const params: Record<string, string | number> = {};
  if (id !== null) {
    filters.push('b.id = $id');
    params.$id = id;
  }
  if (q) {
    filters.push('(instr(pbs_library_lower(b.title), $q) > 0 OR instr(pbs_library_lower(b.author), $q) > 0)');
    params.$q = q.toLowerCase();
  }
  if (status) {
    filters.push('b.enabled = $enabled');
    params.$enabled = status === 'listed' ? 1 : 0;
  }
  if (category === 'uncategorized') filters.push('b.category_id IS NULL');
  else if (category) {
    filters.push('b.category_id = $category');
    params.$category = category;
  }
  if (age === 'unknown') filters.push('b.age_min IS NULL');
  else if (age) {
    filters.push('b.age_min <= $age');
    params.$age = Number(age);
  }
  if (format) {
    filters.push('pbs_library_format(f.original_name) = $format');
    params.$format = format;
  }
  const files = 'LEFT JOIN reading_files f ON f.book_id = b.id';
  const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  const matching = `FROM books b ${format ? files : ''} ${where}`;
  const read = () => {
    const { total } = db.prepare(`SELECT count(*) AS total ${matching}`).get(params) as { total: number };
    // Page the rowids in listAdminBooks order before fetching summaries, tags and file metadata.
    const rows = db.prepare(`WITH selected AS (
        SELECT b.rowid AS rid ${matching} ORDER BY b.created_at, b.rowid LIMIT $limit OFFSET $offset
      )
      SELECT b.id, b.title, b.author, b.summary, b.language, b.tags, b.age_min,
        b.cover_ref IS NOT NULL AS has_cover, b.category_id, c.name AS category_name, b.created_at, b.updated_at,
        b.enabled, pbs_library_format(f.original_name) AS format, b.content_version, b.content_hash,
        (SELECT count(*) FROM chapters ch WHERE ch.book_id=b.id) AS chapter_count
      FROM selected JOIN books b ON b.rowid = selected.rid ${files}
      LEFT JOIN book_categories c ON c.id = b.category_id ORDER BY b.created_at, b.rowid`)
      .all({ ...params, $limit: perPage, $offset: (page - 1) * perPage }) as LibraryRow[];
    const books = rows.map((row) => ({ ...row, tags: JSON.parse(row.tags) as string[],
      has_cover: row.has_cover === 1, enabled: row.enabled === 1 }));
    return { books, total, page, per_page: perPage };
  };
  return db.isTransaction ? read() : withReadTransaction(db, read);
}
