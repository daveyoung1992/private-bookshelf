import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AiJobs, type AiCandidate } from '../src/analysis/ai-jobs.ts';
import { createDatabase } from '../src/db.ts';
import { loadConfig } from '../src/config.ts';
import { seedCharacterBook } from './reader-characters-fixture.ts';
import { BookCast } from '../src/tts/book-cast.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { initAiUsage } from '../src/analysis/ai-usage.ts';
import { CharacterBriefs } from '../src/analysis/character-briefs.ts';
import type { Book } from '../src/types.ts';

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT, author TEXT, summary TEXT,
    content_hash TEXT, content_version INTEGER);
    CREATE TABLE chapters (id TEXT PRIMARY KEY, book_id TEXT, ordinal INTEGER);
    CREATE TABLE ai_current_chapter_heads (book_id TEXT,chapter_id TEXT PRIMARY KEY,result_id INTEGER);
    INSERT INTO books VALUES ('b','样书','佚名','','hash',1);
    INSERT INTO chapters VALUES ('c1','b',1),('c2','b',2);
    INSERT INTO ai_current_chapter_heads VALUES ('b','c2',1);`);
  initAiUsage(db);
  const candidate: AiCandidate = {
    characters: ['甲','乙'].map(name => ({ id: name, name, aliases: [], gender: null, age: null, personality: [],
      confidence: null, evidence: [] })), dialogue: [],
  };
  let generation = 1;
  const analysis = { getBriefSource: () => ({ jobId: 'root', id: 'progressive:root', generation,
    complete: true, completedChapters: 2, read: () => structuredClone(candidate) }) } as unknown as AiJobs;
  const book = { id: 'b', contentHash: 'hash', contentVersion: 1 } as Book;
  const settings = {
    getModels: () => [{ account_id: 'brief-test', model_id: 'm', enabled: true }],
    getDefault: () => ({ account_id: 'brief-test', model_id: 'm' }),
    resolveModel: () => ({ baseUrl: 'https://fixture.invalid', apiKey: 'fixture', modelId: 'm',
      structured: true, connectionKey: 'fixture' }),
  };
  t.after(() => db.close());
  return { db, book, candidate, settings, analysis, advance() { generation++; },
    cover() { db.exec("INSERT INTO ai_current_chapter_heads VALUES ('b','c1',2)"); generation++; } };
}

test('A11 checks real coverage, coalesces completions and pays only for modified character inputs', async t => {
  const f = fixture(t);
  const sent: string[][] = [];
  const interval = process.env.PBS_AI_MIN_START_INTERVAL_MS;
  process.env.PBS_AI_MIN_START_INTERVAL_MS = '0';
  t.after(() => {
    if (interval === undefined) delete process.env.PBS_AI_MIN_START_INTERVAL_MS;
    else process.env.PBS_AI_MIN_START_INTERVAL_MS = interval;
  });
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { characters } = JSON.parse(JSON.parse(String(init.body)).messages.at(-1).content);
    const ids = characters.map((item: { character_id: string }) => item.character_id);
    sent.push(ids);
    const output = { characters: ids.map((character_id: string) => ({ character_id, tier: 'main', identity: String(sent.length) })),
      relations: [{ from_id: '甲', to_id: '乙', label: '同学' }] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } });
  });
  const briefs = new CharacterBriefs(f.db, f.analysis, f.settings);
  const complete = async () => {
    briefs.schedule('b', 'last');
    briefs.schedule('b', 'last');
    await briefs.idle();
  };
  await complete();
  assert.equal(briefs.get(f.book).analysisIncomplete, true);
  assert.deepEqual(sent, []);
  f.cover();
  await complete();
  assert.equal(briefs.get(f.book).status, 'ready');
  f.advance();
  await complete();
  assert.equal(briefs.get(f.book).status, 'ready');
  assert.equal(sent.length, 1);
  f.candidate.characters[1]!.aliases.push('新称呼');
  f.advance();
  assert.equal(briefs.get(f.book).brief, null);
  await complete();
  assert.deepEqual(sent.map(ids => ids.sort()), [['乙','甲'], ['乙']]);
  const result = briefs.get(f.book).brief!;
  assert.deepEqual(result.characters.map(item => item.identity), ['1','2']);
  assert.equal(result.relations.length, 1);
  briefs.close();
  const restarted = new CharacterBriefs(f.db, f.analysis, f.settings);
  assert.equal(restarted.recover(), 0);
  restarted.schedule('b', 'another-job');
  await restarted.idle();
  assert.equal(sent.length, 2);
  assert.deepEqual({ ...f.db.prepare('SELECT calls,total_tokens FROM ai_usage').get() }, { calls: 2, total_tokens: 26 });
  restarted.close();
});

test('A11 upgrades progressive and published ready briefs without enqueueing, billing or replacing reader-visible data', async t => {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:', PBS_DEMO_MODE: '1' }));
  const settings = { getDefault: () => null, resolveModel: () => null };
  const jobs = new AiJobs(db, settings, { autoStart: false, analyzeChapter: async () => assert.fail('unexpected analysis') });
  t.after(() => { jobs.close(); db.close(); });
  initAiUsage(db);
  new BookCast(db, jobs, new ManagedTtsSettings(db, {}));
  db.exec(`CREATE TABLE book_character_briefs (
    book_id TEXT NOT NULL, content_hash TEXT NOT NULL, content_version INTEGER NOT NULL,
    revision_id TEXT NOT NULL, status TEXT NOT NULL, brief_json TEXT, error TEXT, updated_at TEXT NOT NULL,
    generation INTEGER NOT NULL, input_completed INTEGER, send_state TEXT,
    PRIMARY KEY(book_id,content_hash,content_version))`);
  const books = [seedCharacterBook(db), seedCharacterBook(db, true)];
  const published = jobs.saveRevision(`fixture-${books[1]!.id}`, { userId: 'admin', patch: {}, publish: true })!;
  const insert = db.prepare(`INSERT INTO book_character_briefs VALUES (?,?,?,?,'ready',?,NULL,'2026-01-01',7,3,NULL)`);
  const expected = books.map((book, index) => {
    const source = jobs.getBriefSource(book.id)!;
    assert.equal(source.id, index === 0 ? `progressive:fixture-${book.id}` : published.id);
    const id = source.read().characters[0]!.id;
    const brief = { brief_version: 1, characters: [{ character_id: id, tier: 'main', identity: '旧简介', intro: null }], relations: [] };
    insert.run(book.id, book.contentHash, book.contentVersion!, source.id, JSON.stringify(brief));
    return brief;
  });
  let calls = 0;
  for (const boot of [1, 2]) {
    const service = new CharacterBriefs(db, jobs, settings, async () => { calls++; });
    assert.equal(service.recover(), 0);
    for (const [index, book] of books.entries()) {
      const result = service.get(book);
      assert.equal(result.status, 'ready');
      assert.equal(result.updatedAt, '2026-01-01');
      assert.deepEqual(result.brief, expected[index]);
      const row = db.prepare('SELECT * FROM book_character_briefs WHERE book_id=?').get(book.id)!;
      assert.equal(row.input_generation, jobs.getBriefSource(book.id)!.generation);
      assert.ok(row.input_digest && row.character_hashes);
      assert.equal(row.generation, 7);
      service.schedule(book.id, `unrelated-${boot}`);
      await service.idle();
      assert.deepEqual(db.prepare('SELECT * FROM book_character_briefs WHERE book_id=?').get(book.id), row);
    }
    service.close();
  }
  assert.equal(calls, 0);
  assert.equal(db.prepare('SELECT 1 FROM ai_usage_calls').get(), undefined);
});

test('A11 discards a late response when coverage changes while the model is running', async t => {
  const f = fixture(t);
  f.cover();
  const result = Promise.withResolvers<unknown>();
  const briefs = new CharacterBriefs(f.db, f.analysis, f.settings, async () => result.promise);
  briefs.schedule('b', 'last');
  f.db.exec("DELETE FROM ai_current_chapter_heads WHERE chapter_id='c2'");
  result.resolve({ characters: [{ character_id: '甲', tier: 'main' }] });
  await briefs.idle();
  assert.equal(f.db.prepare('SELECT brief_json FROM book_character_briefs').get()!.brief_json, null);
  assert.equal(briefs.get(f.book).analysisIncomplete, true);
  briefs.close();
});
