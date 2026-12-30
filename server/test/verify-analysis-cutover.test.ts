import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { createDatabase } from '../src/db.ts';

const script = join(import.meta.dirname, '../scripts/verify-analysis-cutover.mjs');
const secret = 'private-cutover-sentinel';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), secret));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'legacy.db');
  const output = join(dir, 'rehearsal');
  const migrated = join(output, 'migrated.db');
  const db = createDatabase(loadConfig({ PBS_DB_PATH: input, PBS_DEMO_MODE: '1' }));
  // Pin the input schema independently of the new AiJobs constructor. Include
  // the legacy compound checkpoint FK and the old active-book constraint.
  db.exec(`CREATE TABLE ai_analysis_jobs (
      id TEXT PRIMARY KEY,book_id TEXT REFERENCES books(id),content_hash TEXT,content_version INTEGER,
      account_id TEXT,model_id TEXT,config_id TEXT,status TEXT,error TEXT,retry_at TEXT,requested_by TEXT,
      created_at TEXT,updated_at TEXT,finished_at TEXT,chapter_count INTEGER,owner TEXT,lease_until INTEGER,
      automatic INTEGER DEFAULT 0,demand_priority INTEGER DEFAULT 0,retry_count INTEGER DEFAULT 0,
      retry_history TEXT DEFAULT '[]',retry_account_id TEXT,retry_model_id TEXT);
    CREATE TABLE ai_analysis_chapters (
      job_id TEXT REFERENCES ai_analysis_jobs(id) ON DELETE CASCADE, chapter_id TEXT,ordinal INTEGER,content_hash TEXT,
      candidate_json TEXT,completed_sequence INTEGER,PRIMARY KEY(job_id,chapter_id),UNIQUE(job_id,ordinal));
    CREATE TABLE ai_analysis_chunks (job_id TEXT,chapter_id TEXT,chunk_index INTEGER,candidate_json TEXT,
      input_digest TEXT,structure_version INTEGER,PRIMARY KEY(job_id,chapter_id,chunk_index),
      FOREIGN KEY(job_id,chapter_id) REFERENCES ai_analysis_chapters(job_id,chapter_id) ON DELETE CASCADE);
    CREATE TABLE ai_analysis_revisions (id TEXT PRIMARY KEY,job_id TEXT REFERENCES ai_analysis_jobs(id) ON DELETE CASCADE,
      parent_id TEXT REFERENCES ai_analysis_revisions(id),user_id TEXT,created_at TEXT,published INTEGER,note TEXT,result_json TEXT);
    CREATE TABLE ai_role_revisions (revision_id TEXT PRIMARY KEY REFERENCES ai_analysis_revisions(id) ON DELETE CASCADE,
      analysis_id TEXT,completed INTEGER,state_json TEXT);
    CREATE TABLE ai_analysis_publications (book_id TEXT REFERENCES books(id),content_hash TEXT,content_version INTEGER,
      revision_id TEXT REFERENCES ai_analysis_revisions(id) ON DELETE CASCADE, PRIMARY KEY(book_id,content_hash,content_version));
    CREATE TABLE ai_analysis_usage (id INTEGER PRIMARY KEY,job_id TEXT,chapter_id TEXT,account_id TEXT,model_id TEXT,
      at TEXT,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER,calls INTEGER);
    CREATE TABLE ai_analysis_deferred (book_id TEXT PRIMARY KEY,content_version INTEGER,content_hash TEXT,requested_by TEXT);
    CREATE TABLE tts_reading_jobs (id TEXT PRIMARY KEY,book_id TEXT,content_version INTEGER,content_hash TEXT,
      range_json TEXT,cursor_json TEXT,status TEXT,owner TEXT,lease_until INTEGER,requested_by TEXT,created_at TEXT,updated_at TEXT,error TEXT);
    CREATE UNIQUE INDEX ai_analysis_jobs_active_book_idx ON ai_analysis_jobs(book_id)
      WHERE status IN ('queued','running','paused','waiting_quota');
    CREATE TABLE book_cast_revisions(id TEXT PRIMARY KEY,analysis_revision_id TEXT,assignments_json TEXT);
    CREATE TABLE shared_audio_segments(id TEXT PRIMARY KEY,hash TEXT,actual_voice_id TEXT);
    CREATE TABLE tts_reading_plans(id TEXT PRIMARY KEY, analysis_revision_id TEXT);
    CREATE TABLE audio_jobs(id TEXT PRIMARY KEY,status TEXT,automatic INTEGER,attempt_started INTEGER DEFAULT 0,
      owner TEXT,lease_until INTEGER,error TEXT,regeneration_json TEXT,diff_id TEXT,selection_json TEXT DEFAULT '{"kind":"range"}');
    CREATE TABLE managed_tts_attempts(id TEXT PRIMARY KEY,status TEXT,job_id TEXT,work_key TEXT,requested_chars INTEGER);
    CREATE TABLE tts_plan_work(work_key TEXT PRIMARY KEY,attempt_id TEXT,state TEXT);
    INSERT INTO managed_tts_attempts VALUES('attempt','succeeded',NULL,NULL,7);
    INSERT INTO book_cast_revisions VALUES('cast','progressive:reviewed','[{"character_id":"reviewed:1","voice_id":"${secret}"}]');
    INSERT INTO shared_audio_segments VALUES('clip','${secret}','voice');
    INSERT INTO tts_reading_plans VALUES('plan','progressive:reviewed');
    INSERT INTO user_progress(user_id,book_id,chapter,position,updated_at) SELECT user_id,book_id,1,0.25,'now' FROM allowed_books;
    INSERT INTO tts_usage VALUES('member','${secret}','2026-01',9,1);`);
  const [published, progressive] = db.prepare('SELECT id FROM books ORDER BY rowid').all().map(b => String(b.id));
  function job(id: string, book: string, ordinals: number[]) {
    db.prepare(`INSERT INTO ai_analysis_jobs(id,book_id,content_hash,content_version,account_id,model_id,config_id,status,
      requested_by,created_at,updated_at,chapter_count) SELECT ?,id,content_hash,content_version,'a','m','c','failed',
      ?,'same','same',(SELECT count(*) FROM chapters WHERE book_id=books.id) FROM books WHERE id=?`).run(id, secret, book);
    db.prepare(`INSERT INTO ai_analysis_chapters(job_id,chapter_id,ordinal,content_hash)
      SELECT ?,id,ordinal,content_hash FROM chapters WHERE book_id=?`).run(id, book);
    for (const [index, ordinal] of ordinals.entries()) {
      const { id: chapterId } = db.prepare('SELECT id FROM chapters WHERE book_id=? AND ordinal=?').get(book, ordinal)!;
      const span = { chapterId, start: 0, end: 2, quote: secret, paragraphIndex: 0, endParagraphIndex: 0 };
      const candidate = { characters: [{ name: secret, aliases: [], personality: [], evidence: [span] }],
        dialogue: [{ ...span, speaker: secret }] };
      db.prepare('UPDATE ai_analysis_chapters SET candidate_json=?,completed_sequence=? WHERE job_id=? AND ordinal=?')
        .run(JSON.stringify(candidate), index + 1, id, ordinal);
    }
  }
  job('reviewed', published, [2, 1]);
  job('ignored', published, [1]);
  job('z-old', progressive, [1]);
  job('a-current', progressive, [1]);
  job('newest-empty', progressive, []);
  const edited = JSON.stringify({ characters: [{ id: 'reviewed:1', name: secret, aliases: ['edited'],
    personality: [], evidence: [] }], dialogue: [] });
  db.prepare(`INSERT INTO ai_analysis_revisions VALUES('published','reviewed',NULL,'editor','now',1,NULL,?)`).run(edited);
  db.exec(`INSERT INTO ai_role_revisions VALUES('published','progressive:reviewed',1,'{"reserved":1,"removed":[]}');
    INSERT INTO ai_analysis_revisions VALUES('draft','reviewed','published','editor','now',0,NULL,'{"characters":[],"dialogue":[]}');
    INSERT INTO ai_analysis_publications SELECT book_id,content_hash,content_version,'published' FROM ai_analysis_jobs WHERE id='reviewed';
    INSERT INTO ai_analysis_usage SELECT 1,job_id,chapter_id,'a','m','now',7,2,9,3 FROM ai_analysis_chapters WHERE job_id='reviewed' AND ordinal=1;
    INSERT INTO ai_analysis_chunks SELECT job_id,chapter_id,0,'{}','digest',1 FROM ai_analysis_chapters WHERE job_id='newest-empty';`);
  db.close();

  function change(sql: string) {
    const copy = new DatabaseSync(input);
    try { copy.exec(sql); } finally { copy.close(); }
  }
  function run(keep = true, source = input, dest = output) {
    const previous = readFileSync(input);
    const { stdout, stderr, status } = spawnSync(process.execPath,
      ['--no-warnings', script, '--snapshot', source, '--out-dir', dest, ...(keep ? ['--keep-db'] : [])],
      { encoding: 'utf8', env: { PBS_DB_PATH: join(dir, 'must-not-open.db') } });
    assert.equal(stderr, '');
    assert.doesNotMatch(stdout, /private-cutover-sentinel|reviewed|progressive:|legacy\.db|chapter_id|digest|at Object/);
    assert.equal(existsSync(join(dir, 'must-not-open.db')), false);
    assert.deepEqual(readFileSync(input), previous);
    const report = JSON.parse(stdout);
    assert.equal(status, report.ok ? 0 : 1, stdout);
    return report;
  }
  return { dir, input, output, migrated, change, run };
}

test('two offline initializations preserve the actual publication, progressive source and private history', t => {
  const f = fixture(t);
  chmodSync(f.input, 0o400);
  const report = f.run();
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.retained, true);
  for (const [key, n] of Object.entries({ passes: 2, blockedCalls: 0, foreignKeyErrors: 0, jobs: 5, candidates: 5,
    effective: 3, protected: 1, publishedBooks: 1, progressiveBooks: 1, castRevisions: 1, audioSegments: 1, plans: 1,
    progress: 1, grants: 1, roleEdits: 1, analysisCalls: 3, analysisTokens: 9, checkpoints: 1, ttsAttempts: 1 })) {
    assert.equal(report.counts[key], n, key);
  }
  assert.deepEqual(readdirSync(f.dir).sort(), ['legacy.db', 'rehearsal']);
  assert.deepEqual(readdirSync(f.output), ['migrated.db']);
  assert.equal(statSync(f.output).mode & 0o777, 0o700);
  assert.equal(statSync(f.migrated).mode & 0o777, 0o600);
  const db = new DatabaseSync(f.migrated, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT job_id FROM ai_current_chapter_heads ORDER BY job_id').all().map(r => r.job_id),
      ['a-current', 'reviewed', 'reviewed']);
    assert.equal(db.prepare('SELECT ordinal FROM ai_publication_heads JOIN ai_chapter_heads USING(result_id)').get()!.ordinal, 2);
    assert.equal(db.prepare('SELECT count(*) n FROM ai_analysis_work').get()!.n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM ai_chapter_reviews').get()!.n, 0);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ai_analysis_chapters_reused'").get());
    assert.equal(db.prepare('SELECT hash FROM shared_audio_segments').get()!.hash, secret);
    assert.equal(db.prepare('SELECT input_digest FROM ai_analysis_chunks').get()!.input_digest, 'digest');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
  const preserved = readFileSync(f.migrated);
  assert.equal(f.run().code, 'unsafe_output');
  assert.deepEqual(readFileSync(f.migrated), preserved);
  assert.equal(f.run(true, f.migrated, join(f.dir, 'again')).code, 'not_legacy');
});

test('dry rehearsal cleans its copy and can reuse a private empty directory', t => {
  const f = fixture(t);
  f.change('PRAGMA journal_mode=WAL');
  const report = f.run(false);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.retained, false);
  assert.deepEqual(readdirSync(f.output), []);
  assert.deepEqual(f.run(false), report);
  assert.deepEqual(readdirSync(f.dir).sort(), ['legacy.db', 'rehearsal']);
});

test('no effective chapters produce no fabricated results, including after a restart', t => {
  const f = fixture(t);
  f.change(`DELETE FROM ai_analysis_usage; DELETE FROM ai_analysis_jobs;
    DELETE FROM book_cast_revisions; DELETE FROM shared_audio_segments; DELETE FROM tts_reading_plans;`);
  const report = f.run(false);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.counts.passes, 2);
  assert.equal(report.counts.effective, 0);
  assert.equal(report.counts.candidates, 0);
  assert.equal(report.counts.jobs, 0);
});

test('historical versions are retained without becoming visible and supplements keep their own usage', t => {
  const f = fixture(t);
  f.change(`UPDATE ai_analysis_jobs SET content_version=2 WHERE id='a-current';
    UPDATE books SET content_version=2 WHERE id=(SELECT book_id FROM ai_analysis_jobs WHERE id='a-current');
    INSERT INTO tts_reading_jobs(id,book_id,content_version,content_hash,range_json,cursor_json,status,requested_by,created_at,updated_at)
      SELECT 'reading',id,content_version,content_hash,'{}','{}','ready','member','now','now' FROM books LIMIT 1;
    INSERT INTO ai_analysis_usage VALUES(2,'reading','one','a','m','now',1,1,2,1)`);
  const report = f.run();
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.counts.analysisCalls, 4);
  assert.equal(report.counts.unknownUsage, 0);
  const db = new DatabaseSync(f.migrated, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM ai_chapter_results').get()!.n, 5);
    assert.equal(db.prepare("SELECT count(*) n FROM ai_chapter_heads WHERE job_id='z-old'").get()!.n, 0);
  } finally { db.close(); }
});

test('a completed automatic window keeps 4 of 67 results without dispatching the other 63', t => {
  const f = fixture(t);
  f.change(`DELETE FROM ai_analysis_jobs WHERE id='newest-empty';
    UPDATE ai_analysis_jobs SET automatic=1,status='ready',chapter_count=67 WHERE id='a-current';
    WITH RECURSIVE nums(n) AS (SELECT 2 UNION ALL SELECT n+1 FROM nums WHERE n<67)
      INSERT INTO chapters(id,book_id,ordinal,title,content_ref,content_hash,word_count,text)
      SELECT 'chapter-'||n,book_id,n,'title','ref','hash-'||n,1,'x' FROM nums,ai_analysis_jobs WHERE id='a-current';
    INSERT INTO ai_analysis_chapters SELECT 'a-current',c.id,c.ordinal,c.content_hash,
      CASE WHEN c.ordinal<=4 THEN '{"characters":[],"dialogue":[]}' END,CASE WHEN c.ordinal<=4 THEN c.ordinal END
      FROM chapters c JOIN ai_analysis_jobs j ON c.book_id=j.book_id WHERE j.id='a-current' AND c.ordinal>1`);
  const report = f.run();
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.counts.automaticPrefill, 63);
  assert.equal(report.counts.unresolvedJobs, 0);
  const db = new DatabaseSync(f.migrated, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT chapter_count FROM ai_analysis_jobs WHERE status='ready' AND automatic=1").get()!.chapter_count, 67);
    assert.deepEqual(db.prepare("SELECT ordinal FROM ai_current_chapter_heads WHERE job_id='a-current' ORDER BY ordinal")
      .all().map(r => r.ordinal), [1, 2, 3, 4]);
    assert.equal(db.prepare('SELECT count(*) n FROM ai_analysis_work').get()!.n, 0);
  } finally { db.close(); }
  f.change("UPDATE ai_analysis_jobs SET automatic=0 WHERE id='a-current'");
  const blocked = f.run(true, f.input, join(f.dir, 'manual'));
  assert.equal(blocked.code, 'unresolved_work');
  assert.equal(blocked.counts.incompleteManual, 1);
});

test('historical uncertain receipts, superseded attempts and terminal errors are counted and preserved in full', t => {
  const f = fixture(t);
  f.change(`WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<11)
    INSERT INTO audio_jobs(id,status,automatic,attempt_started,error)
      SELECT 'old-'||n,'superseded',1,1,'inventory_obsolete' FROM nums;
    WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<148)
    INSERT INTO managed_tts_attempts SELECT 'receipt-'||n,'uncertain','old-'||n,'work-'||n,n FROM nums;
    INSERT INTO tts_plan_work VALUES('work-1','receipt-1','ready');
    INSERT INTO audio_jobs(id,status,automatic,error) VALUES('past','failed',0,'attempt_interrupted');
    UPDATE ai_analysis_jobs SET error='request_unknown' WHERE id='newest-empty';
    UPDATE ai_analysis_jobs SET error='timeout' WHERE id='z-old';`);
  const report = f.run();
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.counts.uncertainTtsAttempts, 148);
  assert.equal(report.counts.supersededAttempts, 11);
  assert.equal(report.counts.terminalErrors, 14);
  assert.equal(report.counts.unknownReceipts, 0);
  const before = new DatabaseSync(f.input, { readOnly: true });
  const after = new DatabaseSync(f.migrated, { readOnly: true });
  try {
    for (const table of ['audio_jobs', 'managed_tts_attempts', 'tts_plan_work']) {
      const sql = `SELECT rowid,* FROM ${table} ORDER BY rowid`;
      assert.deepEqual(after.prepare(sql).all(), before.prepare(sql).all());
    }
  } finally { before.close(); after.close(); }
  // Both invalid bytes decode to the same replacement character in JS. A
  // character-level comparison would miss a damaged historical receipt.
  f.change(`UPDATE managed_tts_attempts SET work_key=CAST(x'80' AS TEXT) WHERE id='receipt-1';
    CREATE TRIGGER damage_history AFTER UPDATE ON ai_analysis_jobs BEGIN
      UPDATE managed_tts_attempts SET work_key=CAST(x'81' AS TEXT) WHERE id='receipt-1'; END`);
  assert.equal(f.run(true, f.input, join(f.dir, 'damaged')).code, 'legacy_data_changed');
});

test('unresolved work, unknown origin, stale identity, invalid mappings and foreign keys fail closed', t => {
  const f = fixture(t);
  const clean = readFileSync(f.input);
  for (const [sql, code] of [
    ["UPDATE ai_analysis_jobs SET status='running' WHERE id='reviewed'", 'unresolved_work'],
    ["UPDATE ai_analysis_jobs SET status='paused' WHERE id='reviewed'", 'unresolved_work'],
    ["UPDATE ai_analysis_jobs SET owner='orphan',lease_until=1", 'unresolved_work'],
    ["UPDATE ai_analysis_jobs SET status='waiting_quota',error='request_unknown' WHERE id='newest-empty'", 'unresolved_work'],
    ["UPDATE ai_analysis_jobs SET error='timeout' WHERE id='newest-empty'", 'unresolved_work'],
    ["UPDATE managed_tts_attempts SET status='pending'", 'unresolved_work'],
    ["UPDATE managed_tts_attempts SET status='uncertain'; INSERT INTO tts_plan_work VALUES('work','attempt','dispatched')", 'unresolved_work'],
    ["INSERT INTO audio_jobs(id,status,automatic,error) VALUES('manual','failed',0,'redispatch_required')", 'unresolved_work'],
    ["INSERT INTO audio_jobs(id,status,automatic,error) VALUES('manual','failed',0,'reconciliation_required')", 'unresolved_work'],
    ["INSERT INTO audio_jobs(id,status,automatic,attempt_started) VALUES('active','waiting',1,1)", 'unresolved_work'],
    ["UPDATE ai_analysis_usage SET job_id='missing'", 'unknown_source'],
    ["UPDATE ai_analysis_usage SET chapter_id='missing'", 'unknown_source'],
    ["UPDATE ai_role_revisions SET analysis_id='progressive:ignored'", 'unknown_source'],
    ["UPDATE ai_analysis_jobs SET chapter_count=999", 'invalid_identity_or_candidate'],
    ["UPDATE ai_analysis_chapters SET candidate_json=json_set(candidate_json,'$.dialogue[0].chapterId','other') WHERE job_id='ignored'", 'invalid_identity_or_candidate'],
    ["UPDATE ai_analysis_chapters SET completed_sequence=2 WHERE job_id='reviewed'", 'coverage'],
    ["UPDATE ai_analysis_revisions SET job_id='a-current' WHERE id='published'", 'unknown_source'],
    ["UPDATE ai_analysis_revisions SET published=0", 'unknown_source'],
    ["UPDATE ai_analysis_chapters SET content_hash='changed' WHERE job_id='reviewed'", 'invalid_identity_or_candidate'],
    ["UPDATE ai_analysis_chapters SET candidate_json='null' WHERE job_id='ignored'", 'invalid_identity_or_candidate'],
    ["UPDATE ai_role_revisions SET completed=3", 'publication_boundary'],
    ["PRAGMA foreign_keys=OFF; UPDATE ai_analysis_chunks SET job_id='orphan'", 'foreign_keys'],
  ]) {
    writeFileSync(f.input, clean);
    f.change(sql);
    assert.equal(f.run().code, code, sql);
    assert.deepEqual(readdirSync(f.output), []);
  }
});

test('same-count edits during migration and SQL exceptions cannot release a database or leak details', t => {
  const f = fixture(t);
  const clean = readFileSync(f.input);
  for (const update of ["UPDATE user_progress SET position=0", "UPDATE users SET disabled=1", "UPDATE ai_analysis_usage SET calls=4",
    "UPDATE book_cast_revisions SET assignments_json='[]'", "UPDATE shared_audio_segments SET hash='other'",
    "UPDATE managed_tts_attempts SET requested_chars=8",
    "UPDATE ai_role_revisions SET analysis_id='other'", "UPDATE ai_analysis_chapters SET candidate_json='{}'"]) {
    writeFileSync(f.input, clean);
    f.change(`CREATE TRIGGER change_data AFTER UPDATE ON ai_analysis_jobs BEGIN ${update}; END`);
    assert.equal(f.run().code, 'legacy_data_changed', update);
    assert.deepEqual(readdirSync(f.output), []);
  }
  writeFileSync(f.input, clean);
  f.change(`CREATE TRIGGER abort_migration AFTER UPDATE ON ai_analysis_jobs BEGIN SELECT RAISE(ABORT,'${secret}'); END`);
  assert.equal(f.run().code, 'initialize');
  assert.deepEqual(readdirSync(f.output), []);
});

test('reject sidecars, symlinks, shared directories and paths that could touch the snapshot', t => {
  const f = fixture(t);
  assert.equal(f.run(true, f.input, f.dir).code, 'unsafe_paths');
  assert.equal(f.run(true, f.input, f.input + '-wal').code, 'unsafe_paths');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    writeFileSync(f.input + suffix, secret);
    assert.equal(f.run().code, 'sqlite_sidecar');
    assert.equal(readFileSync(f.input + suffix, 'utf8'), secret);
    rmSync(f.input + suffix);
  }
  const link = join(f.dir, 'alias');
  symlinkSync(f.input, link);
  assert.equal(f.run(true, link).code, 'invalid_snapshot');
  mkdirSync(f.output);
  chmodSync(f.output, 0o755);
  assert.equal(f.run().code, 'unsafe_output');
  const outLink = join(f.dir, 'out-link');
  symlinkSync(f.output, outLink);
  assert.equal(f.run(true, f.input, outLink).code, 'unsafe_output');
  assert.deepEqual(readdirSync(f.output), []);
});
