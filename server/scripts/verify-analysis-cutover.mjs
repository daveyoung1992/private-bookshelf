/**
 * Offline P5 rehearsal. Run with Node 24 from the matching source tree, on a
 * trusted, quiescent single-file backup. No site config, credentials or media.
 * Only a successful --keep-db releases migrated.db. It contains all private data.
 * Stop writers and take a fresh backup before the real cutover. Pair the DB with
 * the matching application, keys and media. Never attach an old worker to it.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  realpathSync, rmSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { serialize } from 'node:v8';

const help = `node server/scripts/verify-analysis-cutover.mjs --snapshot OLD.db --out-dir DIR [--keep-db]
Node.js 24. Use a private, isolated single-file legacy backup outside the checkout.
DIR must be new or empty and private (0700). No network, models or live services.
Runs initialization twice. Only --keep-db retains DIR/migrated.db (0600) on success.
Checks database references only. Does not verify media files, deploy or switch services.`;

// Never interpolate a path, database value, exception message or digest into the report.
const counts = {};
let stage = 'arguments';
function check(condition, code) {
  if (!condition) {
    stage = code;
    throw new Error(code);
  }
}

async function offlineJobs() {
  const deny = () => {
    counts.blockedCalls++;
    check(false, 'offline_violation');
  };
  counts.blockedCalls = 0;
  globalThis.fetch = globalThis.WebSocket = deny;
  // Apply before importing the product graph, including any later dynamic imports.
  registerHooks({ resolve(specifier, context, nextResolve) {
    if (!specifier.startsWith('.') && !['node:crypto', 'node:sqlite', 'node:timers/promises', 'node:util'].includes(specifier)) deny();
    return nextResolve(specifier, context);
  } });
  const { AiJobs } = await import('../src/analysis/ai-jobs.ts');
  const { maxRetries } = await import('../src/analysis/ai-job-runtime.ts');
  const initialize = db => new AiJobs(db, { getModels: deny, getDefault: deny, resolveModel: deny, checkBookAccess: deny },
    { autoStart: false, analyzeChapter: deny, checkQuota: deny, onChapterAnalyzed: deny, onAnalysisComplete: deny });
  return { initialize, maxRetries };
}

const quote = name => `"${name.replaceAll('"', '""')}"`;
const scalar = (db, sql) => Object.values(db.prepare(sql).get())[0];
const count = (db, from) => scalar(db, `SELECT count(*) FROM ${from}`);
const columns = (db, name) => db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(name).map(c => c.name);

function integrity(db) {
  check(scalar(db, 'PRAGMA integrity_check(1)') === 'ok', 'integrity');
  counts.foreignKeyErrors = count(db, 'pragma_foreign_key_check');
  check(!counts.foreignKeyErrors, 'foreign_keys');
}

// Freeze all original columns, including tables supplied by optional subsystems.
// Preserve rowid ordering (used by legacy job selection), binary data and 64-bit
// integers. Stream one row at a time. The digests never leave this process.
function inventory(db) {
  return db.prepare(`SELECT name,wr FROM pragma_table_list WHERE schema='main' AND type='table'
    AND name NOT LIKE 'sqlite_%' ORDER BY name`).all().map(({ name, wr }) => ({
    name, fields: columns(db, name),
    key: wr ? db.prepare('SELECT name FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk').all(name)
      .map(c => quote(c.name)).join(',') : '_rowid_',
  }));
}

function fingerprint(db, tables) {
  const hash = createHash('sha256');
  for (const { name, fields, key } of tables) {
    hash.update(serialize([name, fields, key]));
    // Preserve the entire stored byte sequence even for TEXT with malformed
    // UTF-8. Keep the storage class so a BLOB cannot masquerade as TEXT.
    const values = fields.map(quote).map(f =>
      `typeof(${f}),CASE WHEN typeof(${f})='text' THEN CAST(${f} AS BLOB) ELSE ${f} END`);
    const rows = db.prepare(`SELECT ${key},${values.join(',')} FROM ${quote(name)} ORDER BY ${key}`);
    rows.setReadBigInts(true);
    rows.setReturnArrays(true);
    for (const row of rows.iterate()) hash.update(serialize(row));
  }
  return hash.digest('hex');
}

// Original columns are checked against the baseline on both passes. Avoid
// scanning large media and usage tables twice per pass for the restart check.
function additions(db, original) {
  const previous = new Map(original.map(t => [t.name, new Set(t.fields)]));
  return inventory(db).map(t => ({ ...t, fields: t.fields.filter(f => !previous.get(t.name)?.has(f)) }))
    .filter(t => t.fields.length);
}

// A historical receipt alone cannot authorize a retry. Inspect the same
// restart exceptions as AiJobs.recoverFailedTimeouts and AudioJobs.#recoverJobs
// without running either recovery path or changing pending manual decisions.
function checkWork(db, optional, maxRetries) {
  const jobs = ['ai_analysis_jobs', 'tts_reading_jobs', 'tts_reprocess_jobs', 'audio_jobs'];
  const terminal = table => `status IN ('ready','failed','canceled'${table === 'audio_jobs' ? ",'superseded'" : ''})`;
  counts.unresolvedJobs = jobs.reduce((n, table) => n + optional(table,
    `status IS NULL OR NOT (${terminal(table)}) OR owner IS NOT NULL OR lease_until IS NOT NULL`), 0);
  counts.pending = optional('ai_analysis_deferred') + optional('ai_analysis_starts', `expires>${Date.now()}`) +
    optional('book_character_briefs', "status='pending' OR send_state IS NOT NULL") +
    optional('tts_plan_work', "state NOT IN ('ready','completed')");
  counts.uncertainTtsAttempts = optional('managed_tts_attempts', "status='uncertain'");
  counts.supersededAttempts = optional('audio_jobs', "status='superseded' AND attempt_started<>0");
  counts.terminalErrors = [...jobs, 'book_character_briefs', 'tts_reprocess_chapters'].reduce((n, table) =>
    n + optional(table, `${terminal(table)} AND error IS NOT NULL`), 0);
  counts.unknownReceipts = optional('managed_tts_attempts', "status IS NULL OR status NOT IN ('succeeded','rejected','uncertain')");
  // A superseded inventory row alone has no pending demand. Pending sends,
  // outstanding plan work and leased or resumable jobs are checked separately.
  counts.audioRecovery = optional('audio_jobs', `status='failed' AND coalesce(automatic,0)=0
    AND error IN ('reconciliation_required','redispatch_required') AND NOT (
      regeneration_json IS NULL AND diff_id IS NULL AND json_extract(selection_json,'$.kind')='all')`);
  counts.analysisRecovery = count(db, `ai_analysis_jobs j JOIN books b ON j.book_id=b.id
    AND j.content_hash=b.content_hash AND j.content_version=b.content_version
    WHERE j.status='failed' AND j.error='timeout' AND j.retry_count<${maxRetries}
      AND EXISTS (SELECT 1 FROM ai_analysis_chapters c WHERE c.job_id=j.id AND c.candidate_json IS NULL)
      AND NOT EXISTS (SELECT 1 FROM ai_analysis_jobs newer WHERE newer.book_id=j.book_id AND newer.rowid>j.rowid
        AND newer.content_hash=j.content_hash AND newer.content_version=j.content_version AND newer.automatic=j.automatic)`);
}

function preflight(db, tables, maxRetries) {
  const names = new Set(tables.map(t => t.name));
  const optional = (table, where = '1') => names.has(table) ? count(db, `${table} WHERE ${where}`) : 0;
  check(![...names].some(name => /^(ai_head_schema|ai_chapter_.*|ai_publication_heads|ai_character_keys|ai_analysis_work|ai_analysis_turns)$/.test(name)) &&
    !columns(db, 'ai_analysis_jobs').includes('scope_mode') && !columns(db, 'ai_analysis_chapters').includes('reused_from_job_id'), 'not_legacy');
  for (const name of ['books', 'chapters', 'users', 'allowed_books', 'user_progress', 'ai_analysis_jobs',
    'ai_analysis_chapters', 'ai_analysis_chunks', 'ai_analysis_revisions', 'ai_role_revisions', 'ai_analysis_publications',
    'ai_analysis_usage', 'ai_analysis_deferred', 'tts_reading_jobs']) check(names.has(name), 'missing_schema');

  Object.assign(counts, {
    originalTables: tables.length, books: count(db, 'books'), chapters: count(db, 'chapters'), jobs: count(db, 'ai_analysis_jobs'),
    chapterRows: count(db, 'ai_analysis_chapters'), candidates: count(db, 'ai_analysis_chapters WHERE candidate_json IS NOT NULL'),
    checkpoints: count(db, 'ai_analysis_chunks'), revisions: count(db, 'ai_analysis_revisions'),
    publications: count(db, 'ai_analysis_publications'), roleEdits: count(db, 'ai_role_revisions'),
    chapterEdits: optional('tts_chapter_revisions'), castRevisions: optional('book_cast_revisions'),
    plans: optional('tts_reading_plans'), manifests: optional('tts_audio_manifests'),
    audioSegments: optional('shared_audio_segments'), manifestEntries: optional('tts_manifest_entries'),
    users: count(db, 'users'), grants: count(db, 'allowed_books') + optional('user_group_grants') + optional('ai_book_grants'),
    progress: count(db, 'user_progress') + optional('listening_progress'), usageRows: count(db, 'ai_analysis_usage'),
    analysisCalls: scalar(db, 'SELECT coalesce(sum(calls),0) FROM ai_analysis_usage'),
    analysisTokens: scalar(db, 'SELECT coalesce(sum(total_tokens),0) FROM ai_analysis_usage'),
    otherAiCalls: optional('ai_usage_calls'), ttsAttempts: optional('managed_tts_attempts'),
  });
  checkWork(db, optional, maxRetries);
  // The batch ledger also contains reading supplements. Deleted job history can
  // leave unassignable usage. Never silently attribute it to a chapter job.
  counts.unknownUsage = count(db, `ai_analysis_usage u LEFT JOIN ai_analysis_jobs j ON j.id=u.job_id
    LEFT JOIN tts_reading_jobs s ON s.id=u.job_id LEFT JOIN ai_analysis_chapters a USING(job_id,chapter_id)
    WHERE (j.id IS NULL)=(s.id IS NULL) OR (j.id IS NOT NULL AND a.chapter_id IS NULL)`);
  counts.unknownSources = count(db, `ai_analysis_publications p LEFT JOIN ai_analysis_revisions r ON r.id=p.revision_id
    LEFT JOIN ai_analysis_jobs j ON j.id=r.job_id WHERE r.published IS NOT 1 OR j.book_id IS NOT p.book_id
      OR j.content_hash IS NOT p.content_hash OR j.content_version IS NOT p.content_version
      OR NOT EXISTS(SELECT 1 FROM ai_analysis_chapters c WHERE c.job_id=j.id AND c.candidate_json IS NOT NULL)`) +
    count(db, `ai_role_revisions rr JOIN ai_analysis_revisions r ON r.id=rr.revision_id
      WHERE r.published<>1 OR (rr.analysis_id<>'progressive:'||r.job_id AND NOT EXISTS (
        SELECT 1 FROM ai_analysis_revisions base WHERE base.id=rr.analysis_id AND base.job_id=r.job_id AND base.published=1))`) +
    count(db, `ai_analysis_jobs WHERE automatic IS NULL OR automatic NOT IN (0,1)
      OR coalesce(trim(requested_by),'')='' OR coalesce(trim(id),'')=''`);
  counts.identityConflicts = count(db, `ai_analysis_jobs j JOIN books b ON b.id=j.book_id
    WHERE j.content_version=b.content_version AND j.content_hash<>b.content_hash`) +
    count(db, `ai_analysis_chapters a JOIN ai_analysis_jobs j ON j.id=a.job_id
      JOIN books b ON b.id=j.book_id AND b.content_version=j.content_version AND b.content_hash=j.content_hash
      LEFT JOIN chapters c ON c.id=a.chapter_id AND c.book_id=b.id AND c.ordinal=a.ordinal AND c.content_hash=a.content_hash
      WHERE c.id IS NULL`);
  // Old automatic jobs prefilled the directory even when only a small window
  // was requested. Keep those rows and the original total, without inferring work.
  counts.automaticPrefill = count(db, `ai_analysis_chapters a JOIN ai_analysis_jobs j ON a.job_id=j.id
    WHERE j.automatic=1 AND j.status='ready' AND a.candidate_json IS NULL`);
  counts.incompleteManual = count(db, `ai_analysis_jobs j WHERE j.status='ready' AND j.automatic=0 AND EXISTS(
    SELECT 1 FROM ai_analysis_chapters a WHERE a.job_id=j.id AND a.candidate_json IS NULL)`);
  counts.invalidTasks = count(db, `ai_analysis_jobs j WHERE j.chapter_count<>(
    SELECT count(*) FROM ai_analysis_chapters a WHERE a.job_id=j.id)`);
  counts.invalidCandidates = count(db, `ai_analysis_chapters a WHERE candidate_json IS NOT NULL AND
    (CASE WHEN json_valid(candidate_json) THEN json_type(candidate_json,'$.characters') IS NOT 'array'
      OR json_type(candidate_json,'$.dialogue') IS NOT 'array' OR EXISTS (
        SELECT 1 FROM json_tree(a.candidate_json) WHERE key='chapterId' AND atom IS NOT a.chapter_id)
      ELSE 1 END OR typeof(completed_sequence)<>'integer' OR completed_sequence<1)`);
  check(!counts.unresolvedJobs && !counts.pending && !counts.unknownReceipts && !counts.incompleteManual &&
    !counts.audioRecovery && !counts.analysisRecovery, 'unresolved_work');
  check(!counts.unknownSources && !counts.unknownUsage, 'unknown_source');
  check(!counts.identityConflicts && !counts.invalidCandidates && !counts.invalidTasks, 'invalid_identity_or_candidate');
}

// Reconstruct the pre-cutover currentCastJob independently, without consulting
// the new heads or filtering away missing/mismatched chapters through a JOIN.
function legacySelection(db) {
  const published = db.prepare(`SELECT r.job_id,p.revision_id,rr.analysis_id,rr.completed FROM ai_analysis_publications p
    JOIN ai_analysis_revisions r ON r.id=p.revision_id LEFT JOIN ai_role_revisions rr ON rr.revision_id=r.id
    WHERE p.book_id=? AND p.content_version=? AND p.content_hash=?`);
  const progressive = db.prepare(`SELECT j.id AS job_id FROM ai_analysis_jobs j WHERE j.book_id=? AND j.content_version=?
    AND j.content_hash=? AND EXISTS(SELECT 1 FROM ai_analysis_chapters a WHERE a.job_id=j.id AND a.candidate_json IS NOT NULL)
    ORDER BY j.rowid DESC LIMIT 1`);
  const chapters = db.prepare(`SELECT chapter_id,ordinal,content_hash AS chapter_hash,completed_sequence
    FROM ai_analysis_chapters WHERE job_id=? AND candidate_json IS NOT NULL ORDER BY ordinal`);
  const selections = [];
  counts.effective = counts.protected = counts.publishedBooks = 0;
  for (const book of db.prepare('SELECT id,content_version,content_hash FROM books ORDER BY id').iterate()) {
    const key = [book.id, book.content_version, book.content_hash];
    const source = published.get(...key) ?? progressive.get(...key);
    if (!source) continue;
    const rows = chapters.all(source.job_id);
    const revision = source.revision_id ?? null;
    const prefix = revision ? source.completed ?? rows.length : 0;
    check(Number.isSafeInteger(prefix) && prefix >= 0 && prefix <= rows.length && (!revision || prefix > 0), 'publication_boundary');
    const ordered = [...rows].sort((a, b) => a.completed_sequence - b.completed_sequence);
    const protectedIds = new Set(ordered.slice(0, prefix).map(r => r.chapter_id));
    selections.push({ key, job: source.job_id, revision, rows, protectedIds,
      analysis: source.analysis_id ?? revision ?? `progressive:${source.job_id}` });
    counts.effective += rows.length;
    counts.protected += prefix;
    if (revision) counts.publishedBooks++;
  }
  counts.progressiveBooks = selections.length - counts.publishedBooks;
  return selections;
}

function verifySelection(db, jobs, selections) {
  check(count(db, 'ai_chapter_sources') === selections.length && count(db, 'ai_chapter_heads') === counts.effective &&
    count(db, 'ai_current_chapter_heads') === counts.effective && count(db, 'ai_publication_heads') === counts.protected, 'coverage');
  check(count(db, 'ai_chapter_results') === counts.candidates && !count(db, `ai_analysis_chapters a
    LEFT JOIN ai_chapter_results r USING(job_id,chapter_id) WHERE a.candidate_json IS NOT NULL AND r.id IS NULL`), 'results');
  const heads = db.prepare(`SELECT h.chapter_id,h.ordinal,h.chapter_hash,a.completed_sequence,p.revision_id
    FROM ai_current_chapter_heads h JOIN ai_chapter_results r ON r.id=h.result_id AND r.job_id=h.job_id AND r.chapter_id=h.chapter_id
    JOIN ai_analysis_chapters a ON a.job_id=r.job_id AND a.chapter_id=r.chapter_id
    LEFT JOIN ai_publication_heads p ON p.result_id=r.id AND p.chapter_id=r.chapter_id
    WHERE h.book_id=? AND h.content_version=? AND h.content_hash=? AND h.job_id=? ORDER BY h.ordinal`);
  for (const { key, job, revision, rows, protectedIds, analysis } of selections) {
    const actual = heads.all(...key, job);
    check(actual.length === rows.length && actual.every(({ revision_id, ...row }, i) =>
      revision_id === (protectedIds.has(row.chapter_id) ? revision : null) &&
      isDeepStrictEqual(row, { ...rows[i] })), 'head_identity');
    const cast = jobs.getCastAnalysis(key[0]);
    check(cast?.id === analysis && cast.roleSource?.jobId === job && cast.roleSource.baseRevisionId === revision &&
      isDeepStrictEqual(cast.completedChapterIds, rows.map(r => r.chapter_id)), 'cast_source');
    // All original bytes have already been checked. Replay the pinned job's
    // historical reader, including completions after an edited prefix. A newer
    // unpublished draft must not replace the publication in this comparison.
    const expected = revision ? jobs.liveRevision(job, db.prepare('SELECT * FROM ai_analysis_revisions WHERE id=?').get(revision), rows.length)
      : jobs.result(job, { includeChapters: false }).candidate;
    const current = cast.read();
    check(Array.isArray(expected.characters) && Array.isArray(expected.dialogue) &&
      isDeepStrictEqual(current.characters, expected.characters) && isDeepStrictEqual(current.dialogue, expected.dialogue), 'cast_content');
  }
}

function database(path, readOnly, run) {
  const db = new DatabaseSync(path, { readOnly, enableForeignKeyConstraints: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
    return run(db);
  } finally { db.close(); }
}

function rehearse(path, { initialize, maxRetries }) {
  stage = 'preflight';
  const before = database(path, true, db => {
    db.exec('BEGIN');
    integrity(db);
    const tables = inventory(db);
    preflight(db, tables, maxRetries);
    return { tables, selections: legacySelection(db), data: fingerprint(db, tables) };
  });
  let first;
  for (const pass of [1, 2]) {
    stage = 'initialize';
    const snapshot = database(path, false, db => {
      const jobs = initialize(db);
      try {
        db.exec('PRAGMA query_only=ON; BEGIN');
        stage = 'verify';
        integrity(db);
        check(!counts.blockedCalls && !count(db, 'ai_analysis_work') && !count(db, 'ai_analysis_turns') &&
          !count(db, 'ai_chapter_reviews') &&
          !count(db, "ai_analysis_jobs WHERE scope_mode<>'legacy' OR targeted<>0") &&
          !count(db, 'ai_analysis_chapters WHERE reused_from_job_id IS NOT NULL OR dispatch_no IS NOT NULL') &&
          count(db, 'ai_head_schema WHERE version=1') === 1, 'unexpected_execution');
        check(fingerprint(db, before.tables) === before.data, 'legacy_data_changed');
        verifySelection(db, jobs, before.selections);
        const schema = db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all();
        const data = fingerprint(db, additions(db, before.tables));
        return { schema, data, sequence: db.prepare('SELECT * FROM sqlite_sequence ORDER BY name').all() };
      } finally { jobs.close(); }
    });
    if (pass === 1) first = snapshot;
    else check(isDeepStrictEqual(snapshot, first), 'not_idempotent');
    counts.passes = pass;
  }
}

function standalone(path) {
  const stat = lstatSync(path, { bigint: true });
  check(stat.isFile() && stat.size > 0n, 'invalid_snapshot');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    check(!lstatSync(path + suffix, { throwIfNoEntry: false }), 'sqlite_sidecar');
  }
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
}

async function main() {
  const { values } = parseArgs({ options: { snapshot: { type: 'string' }, 'out-dir': { type: 'string' },
    'keep-db': { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) return console.log(help);
  check(values.snapshot && values['out-dir'], 'arguments');
  process.umask(0o077);
  stage = 'paths';
  const canonical = path => join(realpathSync(dirname(resolve(path))), basename(resolve(path)));
  const input = canonical(values.snapshot);
  const out = canonical(values['out-dir']);
  const root = realpathSync(join(import.meta.dirname, '../..'));
  check([input, out].every(p => p !== root && !p.startsWith(root + sep)) && out !== dirname(input) &&
    !['', '-wal', '-shm', '-journal'].some(s => out === input + s), 'unsafe_paths');
  const original = standalone(input);
  if (!lstatSync(out, { throwIfNoEntry: false })) mkdirSync(out, { mode: 0o700 });
  const directory = lstatSync(out);
  check(directory.isDirectory() && directory.uid === process.getuid() && !(directory.mode & 0o077) && !readdirSync(out).length, 'unsafe_output');
  stage = 'dependencies';
  const runtime = await offlineJobs();
  stage = 'copy';
  const work = mkdtempSync(join(out, '.verify-'));
  try {
    // SQLite never opens the input, even read-only (WAL readers can create sidecars).
    const copy = join(work, 'work.db');
    copyFileSync(input, copy, constants.COPYFILE_EXCL);
    chmodSync(copy, 0o600);
    check(isDeepStrictEqual(original, standalone(input)), 'snapshot_changed');
    rehearse(copy, runtime);
    stage = 'finalize';
    standalone(copy);
    check(isDeepStrictEqual(original, standalone(input)), 'snapshot_changed');
    if (values['keep-db']) linkSync(copy, join(out, 'migrated.db')); // atomic, no overwrite
  } finally { rmSync(work, { recursive: true, force: true }); }
  console.log(JSON.stringify({ ok: true, retained: Boolean(values['keep-db']), counts }));
}

try { await main(); }
catch {
  console.log(JSON.stringify({ ok: false, code: stage, counts }));
  process.exitCode = 1;
}
