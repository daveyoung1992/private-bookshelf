import type { DatabaseSync } from 'node:sqlite';
import { AiJobError } from './ai-job-runtime.ts';

// One immutable result references its producer's checkpoint. Reuse records point to that
// producer, never to a chain of consuming jobs. A head is the only current selection.
const schema = `
  CREATE TABLE IF NOT EXISTS ai_chapter_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, chapter_id TEXT NOT NULL,
    UNIQUE(job_id,chapter_id), FOREIGN KEY(job_id,chapter_id)
      REFERENCES ai_analysis_chapters(job_id,chapter_id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS ai_chapter_heads (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, content_version INTEGER NOT NULL,
    content_hash TEXT NOT NULL, chapter_id TEXT NOT NULL, ordinal INTEGER NOT NULL, chapter_hash TEXT NOT NULL,
    job_id TEXT NOT NULL, result_id INTEGER NOT NULL REFERENCES ai_chapter_results(id) ON DELETE CASCADE,
    PRIMARY KEY(book_id,content_version,content_hash,chapter_id)
  );
  CREATE INDEX IF NOT EXISTS ai_chapter_head_order ON ai_chapter_heads(book_id,content_version,content_hash,ordinal);
  CREATE TABLE IF NOT EXISTS ai_chapter_sources (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, content_version INTEGER NOT NULL,
    content_hash TEXT NOT NULL, root_job TEXT NOT NULL, PRIMARY KEY(book_id,content_version,content_hash)
  );
  CREATE TABLE IF NOT EXISTS ai_publication_heads (
    revision_id TEXT NOT NULL REFERENCES ai_analysis_revisions(id) ON DELETE CASCADE,
    chapter_id TEXT NOT NULL, result_id INTEGER NOT NULL REFERENCES ai_chapter_results(id) ON DELETE CASCADE,
    PRIMARY KEY(revision_id,chapter_id)
  );
  CREATE VIEW IF NOT EXISTS ai_current_chapter_heads AS SELECT h.* FROM ai_chapter_heads h
    JOIN books b ON b.id=h.book_id AND b.content_hash=h.content_hash AND b.content_version=h.content_version
    JOIN chapters c ON c.book_id=b.id AND c.id=h.chapter_id AND c.ordinal=h.ordinal AND c.content_hash=h.chapter_hash;
  CREATE TABLE IF NOT EXISTS ai_chapter_reviews (
    job_id TEXT PRIMARY KEY REFERENCES ai_analysis_jobs(id) ON DELETE CASCADE,
    result_id INTEGER NOT NULL REFERENCES ai_chapter_results(id) ON DELETE CASCADE,
    prior_id INTEGER NOT NULL REFERENCES ai_chapter_results(id) ON DELETE CASCADE,
    revision_id TEXT NOT NULL REFERENCES ai_analysis_revisions(id) ON DELETE CASCADE,
    chapter_id TEXT NOT NULL, ordinal INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ai_character_keys (
    root_job TEXT NOT NULL REFERENCES ai_analysis_jobs(id) ON DELETE CASCADE,
    name_key TEXT NOT NULL, character_id TEXT NOT NULL, PRIMARY KEY(root_job,name_key)
  );
  CREATE TABLE IF NOT EXISTS ai_head_schema (version INTEGER PRIMARY KEY CHECK(version=1));`;

const producer = `SELECT j.book_id,j.content_version,j.content_hash,c.chapter_id,c.ordinal,c.content_hash,j.id,r.id
  FROM ai_analysis_chapters c JOIN ai_analysis_jobs j ON j.id=c.job_id
  JOIN ai_chapter_results r ON r.job_id=c.job_id AND r.chapter_id=c.chapter_id
  JOIN chapters ch ON ch.id=c.chapter_id AND ch.book_id=j.book_id AND ch.ordinal=c.ordinal AND ch.content_hash=c.content_hash
  JOIN books b ON b.id=j.book_id AND b.content_version=j.content_version AND b.content_hash=j.content_hash`;

/** Run inside the schema transaction, before any jobs can be claimed. Only the old
 * effective source may seed visibility. Other historical jobs remain inspectable. */
export function initChapterHeads(db: DatabaseSync) {
  db.exec(schema);
  if (!db.prepare('SELECT 1 FROM ai_head_schema WHERE version=1').get()) {
    db.exec(`INSERT INTO ai_chapter_results(job_id,chapter_id)
      SELECT c.job_id,c.chapter_id FROM ai_analysis_chapters c JOIN ai_analysis_jobs j ON j.id=c.job_id
      WHERE c.candidate_json IS NOT NULL ORDER BY j.rowid,c.completed_sequence,c.ordinal;
      INSERT INTO ai_chapter_sources SELECT b.id,b.content_version,b.content_hash,j.id FROM books b
      JOIN ai_analysis_jobs j ON j.id=coalesce(
        (SELECT r.job_id FROM ai_analysis_publications p JOIN ai_analysis_revisions r ON r.id=p.revision_id AND r.published=1
          WHERE p.book_id=b.id AND p.content_version=b.content_version AND p.content_hash=b.content_hash),
        (SELECT a.id FROM ai_analysis_jobs a WHERE a.book_id=b.id AND a.content_version=b.content_version AND a.content_hash=b.content_hash
          AND EXISTS (SELECT 1 FROM ai_analysis_chapters c WHERE c.job_id=a.id AND c.candidate_json IS NOT NULL)
          ORDER BY a.rowid DESC LIMIT 1));
      INSERT INTO ai_chapter_heads ${producer} JOIN ai_chapter_sources s ON s.root_job=j.id;
      INSERT INTO ai_publication_heads SELECT p.revision_id,h.chapter_id,h.result_id FROM ai_current_chapter_heads h
        JOIN ai_analysis_publications p USING(book_id,content_version,content_hash)
        LEFT JOIN ai_role_revisions rr ON rr.revision_id=p.revision_id
        JOIN ai_analysis_chapters c ON c.job_id=h.job_id AND c.chapter_id=h.chapter_id
        WHERE rr.completed IS NULL OR c.completed_sequence<=rr.completed;
      INSERT INTO ai_head_schema VALUES(1);`);
  }
  // Untargeted producers can also complete via imported checkpoints. Never make a
  // reused target the source of a chapter or supersede a visible chapter on insert.
  for (const op of ['INSERT','UPDATE OF candidate_json']) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS ai_head_${op === 'INSERT' ? 'insert' : 'update'} AFTER ${op} ON ai_analysis_chapters
      WHEN NEW.candidate_json IS NOT NULL AND NEW.reused_from_job_id IS NULL AND
        EXISTS(SELECT 1 FROM ai_analysis_jobs WHERE id=NEW.job_id AND targeted=0)
      BEGIN
        INSERT OR IGNORE INTO ai_chapter_results(job_id,chapter_id) VALUES(NEW.job_id,NEW.chapter_id);
        INSERT OR IGNORE INTO ai_chapter_sources SELECT book_id,content_version,content_hash,id
          FROM ai_analysis_jobs WHERE id=NEW.job_id;
        INSERT OR IGNORE INTO ai_chapter_heads ${producer} WHERE c.job_id=NEW.job_id AND c.chapter_id=NEW.chapter_id;
      END;`);
  }
}

export function activeChapter(db: DatabaseSync, bookId: string, chapterId: string) {
  return db.prepare(`SELECT h.job_id,c.candidate_json FROM ai_current_chapter_heads h JOIN ai_analysis_chapters c
    ON c.job_id=h.job_id AND c.chapter_id=h.chapter_id WHERE h.book_id=? AND h.chapter_id=?`).get(bookId,chapterId) as
    {job_id:string; candidate_json:string} | undefined;
}

export function coverage(db: DatabaseSync, bookId: string) {
  const row = db.prepare(`SELECT count(*) AS completed,coalesce(sum(result_id),0) AS generation,
    (SELECT count(*) FROM chapters WHERE book_id=?1) AS total FROM ai_current_chapter_heads WHERE book_id=?1`).get(bookId) as
    {completed:number;total:number;generation:number};
  return { ...row, complete: row.total>0 && row.total===row.completed };
}

export function hasFullCoverage(db: DatabaseSync, bookId: string) { return coverage(db, bookId).complete; }

export function currentSource(db: DatabaseSync, bookId: string) {
  return db.prepare(`SELECT s.root_job,j.targeted, p.revision_id,coalesce(rr.analysis_id,p.revision_id,'progressive:'||s.root_job) AS id
    FROM books b JOIN ai_chapter_sources s ON b.id=s.book_id AND b.content_hash=s.content_hash AND b.content_version=s.content_version
    JOIN ai_analysis_jobs j ON j.id=s.root_job
    LEFT JOIN ai_analysis_publications p ON p.book_id=s.book_id AND p.content_hash=s.content_hash AND p.content_version=s.content_version
    LEFT JOIN ai_role_revisions rr ON rr.revision_id=p.revision_id
    WHERE b.id=? AND EXISTS(SELECT 1 FROM ai_current_chapter_heads h WHERE h.book_id=b.id)`).get(bookId) as
    { root_job:string;targeted:number;revision_id:string|null;id:string } | undefined;
}

export function currentAnalysisId(db: DatabaseSync, bookId: string) { return currentSource(db,bookId)?.id ?? null; }

export function commitChapterHead(db: DatabaseSync, jobId: string, chapterId: string, base?: string, approved = false) {
  const row = db.prepare(`SELECT j.book_id,j.targeted,j.scope_mode,c.ordinal FROM ai_analysis_jobs j
    JOIN ai_analysis_chapters c ON j.id=c.job_id WHERE j.id=? AND c.chapter_id=? AND c.candidate_json IS NOT NULL
    AND c.reused_from_job_id IS NULL`).get(jobId,chapterId);
  if (!row) throw new AiJobError('book_changed');
  const book = String(row.book_id);
  const old = activeChapter(db,book,chapterId);
  if (old?.job_id===jobId) return true;
  if (old && row.scope_mode==='missing') throw new AiJobError('revision_conflict');
  const protectedResult = old && !approved && db.prepare(`SELECT e.result_id,p.revision_id,rr.revision_id AS role_edit
    FROM ai_publication_heads e JOIN ai_analysis_publications p USING(revision_id)
    JOIN ai_current_chapter_heads h ON h.book_id=p.book_id AND h.chapter_id=e.chapter_id AND h.result_id=e.result_id
      AND p.content_version=h.content_version AND p.content_hash=h.content_hash
    LEFT JOIN ai_role_revisions rr ON rr.revision_id=p.revision_id WHERE h.book_id=? AND e.chapter_id=?`).get(book,chapterId);
  db.prepare('INSERT OR IGNORE INTO ai_chapter_results(job_id,chapter_id) VALUES(?,?)').run(jobId,chapterId);
  if (protectedResult) {
    // The original whole-book review path keeps candidates separate from its publication.
    if (!row.targeted) return true;
    // An alias-only revision can inherit manually corrected dialogue from its parent.
    const reviewedAncestor = protectedResult.role_edit && db.prepare(`WITH RECURSIVE lineage(id) AS (
      SELECT ? UNION SELECT r.parent_id FROM ai_analysis_revisions r JOIN lineage l ON l.id=r.id WHERE r.parent_id IS NOT NULL
    ) SELECT 1 FROM lineage l JOIN ai_analysis_revisions r ON r.id=l.id AND r.published=1
      LEFT JOIN ai_role_revisions a ON a.revision_id=l.id WHERE a.revision_id IS NULL LIMIT 1`)
      .get(protectedResult.revision_id!);
    if (!protectedResult.role_edit || reviewedAncestor) {
      db.prepare(`INSERT INTO ai_chapter_reviews(job_id,result_id,prior_id,revision_id,chapter_id,ordinal)
        SELECT job_id,id,?,?,chapter_id,? FROM ai_chapter_results WHERE job_id=? AND chapter_id=?`)
        .run(protectedResult.result_id!, protectedResult.revision_id!, row.ordinal!, jobId, chapterId);
      db.prepare(`UPDATE tts_reading_hints SET base_analysis_id=? WHERE job_id=? AND task_kind='analysis'
        AND chapter_ordinal=? AND base_analysis_id=?`).run('pending:'+jobId,jobId,row.ordinal!,base??null);
      return false;
    }
  }
  db.prepare(`INSERT OR IGNORE INTO ai_chapter_sources SELECT book_id,content_version,content_hash,id
    FROM ai_analysis_jobs WHERE id=?`).run(jobId);
  const result = db.prepare(`INSERT INTO ai_chapter_heads ${producer} WHERE c.job_id=? AND c.chapter_id=?
    ON CONFLICT(book_id,content_version,content_hash,chapter_id) DO UPDATE SET
      result_id=excluded.result_id,job_id=excluded.job_id,ordinal=excluded.ordinal,chapter_hash=excluded.chapter_hash`).run(jobId,chapterId);
  if (!result.changes) throw new AiJobError('book_changed');
  if (old) {
    // Keep old plans and active sessions pinned to their recorded revision, but never
    // let that revision override a later analysis when preparing the next plan.
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='tts_superseded_chapter_revisions'").get()) {
      db.prepare(`INSERT OR IGNORE INTO tts_superseded_chapter_revisions
        SELECT r.id FROM tts_chapter_revisions r JOIN ai_current_chapter_heads h
          ON r.book_id=h.book_id AND r.content_version=h.content_version AND r.chapter_ordinal=h.ordinal
          AND r.chapter_hash=h.chapter_hash WHERE h.book_id=? AND h.chapter_id=? AND r.analysis_id=?`)
        .run(book,chapterId,base??null);
    }
    db.prepare(`UPDATE tts_reading_hints SET base_analysis_id='retired:'||id
      WHERE book_id=? AND chapter_ordinal=? AND base_analysis_id=? AND job_id<>? AND task_kind='analysis'`)
      .run(book,row.ordinal!,base??null,jobId);
  }
  if (approved) db.prepare(`UPDATE tts_reading_hints SET base_analysis_id=? WHERE job_id=? AND task_kind='analysis'
    AND chapter_ordinal=? AND base_analysis_id=?`).run(base??null,jobId,row.ordinal!,'pending:'+jobId);
  return true;
}
