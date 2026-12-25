import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CharacterBriefs, validateBrief } from '../src/analysis/character-briefs.ts';
import { buildCharactersView } from '../src/routes/characters.ts';
import { readerCharacterId } from '../src/analysis/reader-character-id.ts';
import type { AiCandidate, AiJobs } from '../src/analysis/ai-jobs.ts';
import type { Book } from '../src/types.ts';
import { deferAiAccount } from '../src/analysis/ai-provider.ts';
import { coolModel } from '../src/analysis/model-pool.ts';
import { initAiUsage } from '../src/analysis/ai-usage.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';
import { seedCharacterBook } from './reader-characters-fixture.ts';
import { randomUUID } from 'node:crypto';

// Fictional fixture only; no real book content.
const candidate: AiCandidate = {
  characters: [
    { id: 'shen', name: '沈青', aliases: ['青兒'], gender: 'female', age: null,
      personality: [], confidence: null,
      evidence: [{ start: 0, end: 2, quote: '沈青', chapterId: 'c1', paragraphIndex: 0, endParagraphIndex: 0 }] },
    { id: 'lu', name: '陸師傅', aliases: [], gender: 'male', age: null,
      personality: [], confidence: null,
      evidence: [{ start: 0, end: 3, quote: '陸師傅', chapterId: 'c1', paragraphIndex: 1, endParagraphIndex: 1 }] },
    { id: 'passerby', name: '路人甲', aliases: [], gender: 'unknown', age: null,
      personality: [], confidence: null, evidence: [] },
  ],
  dialogue: [
    ...Array.from({ length: 200 }, (_, i) => ({
      start: i, end: i + 1, quote: 'x', chapterId: 'c1', paragraphIndex: i,
      endParagraphIndex: i, characterId: 'shen',
    })),
    ...Array.from({ length: 120 }, (_, i) => ({
      start: i, end: i + 1, quote: 'y', chapterId: 'c2', paragraphIndex: i,
      endParagraphIndex: i, characterId: 'lu',
    })),
    { start: 0, end: 1, quote: 'z', chapterId: 'c2', paragraphIndex: 9,
      endParagraphIndex: 9, characterId: 'passerby' },
  ],
};
const ordinals = new Map([['c1', 1], ['c2', 2]]);

test('validateBrief drops unknown ids, overlong text and dangling relations', () => {
  const brief = validateBrief({
    characters: [
      { character_id: 'shen', tier: 'main', identity: '醫館學徒', intro: '沈家二小姐' },
      { character_id: 'ghost', tier: 'main', identity: '不存在' },
      { character_id: 'lu', tier: 'main', identity: 'x'.repeat(41) },
      { character_id: 'shen', tier: 'supporting' },
    ],
    relations: [
      { from_id: 'lu', to_id: 'shen', label: '師徒' },
      { from_id: 'lu', to_id: 'ghost', label: '師徒' },
      { from_id: 'lu', to_id: 'lu', label: '自己' },
    ],
  }, candidate, ordinals);
  assert.deepEqual(brief.characters.map((item) => [item.character_id, item.tier, item.identity]),
    [['shen', 'main', '醫館學徒'], ['lu', 'main', null]]);
  assert.deepEqual(brief.relations, [{ from_id: 'lu', to_id: 'shen', label: '師徒' }]);
});

test('validateBrief demotes a negligible main character and rejects empty output', () => {
  const manyChapters = new Map([...ordinals,
    ...Array.from({ length: 38 }, (_, i) => [`cx${i}`, i + 3] as [string, number])]);
  const brief = validateBrief({
    characters: [{ character_id: 'passerby', tier: 'main' }, { character_id: 'shen', tier: 'main' }],
    relations: [],
  }, candidate, manyChapters);
  assert.equal(brief.characters[0]?.tier, 'supporting');
  assert.throws(() => validateBrief({ characters: [], relations: [] }, candidate, ordinals));
  assert.throws(() => validateBrief(null, candidate, ordinals));
});

const brief = validateBrief({
  characters: [
    { character_id: 'shen', tier: 'main', identity: '醫館學徒' },
    { character_id: 'lu', tier: 'main', identity: '醫館師傅' },
  ],
  relations: [{ from_id: 'lu', to_id: 'shen', label: '師徒' }],
}, candidate, ordinals);

test('book view gives important characters directly, sanitizing hidden voice targets', () => {
  const view = buildCharactersView({
    bookId: 'b1', candidate, ordinals, chapter: null,
    brief: { status: 'ready', analysisIncomplete: false,
      updatedAt: '2026-12-22T00:00:00.000Z', brief },
    assignments: [
      { character_id: 'shen', voice_id: 'public-voice' },
      { character_id: 'lu', voice_id: 'hidden-group' },
    ],
    publicVoiceIds: new Set(['public-voice']),
  });
  assert.equal(view.view, 'book');
  assert.equal(view.brief_status, 'ready');
  assert.equal(view.analysis_incomplete, false);
  assert.equal(view.brief_updated_at, '2026-12-22T00:00:00.000Z');
  // Public ids only: internal character ids never leave the endpoint, and
  // semantic relations are mapped to the same public ids temporary voice uses.
  assert.deepEqual(view.characters.map((item) => item.id),
    ['shen', 'lu', 'passerby'].map((id) => readerCharacterId('b1', id)));
  assert.equal(view.characters[0]?.tier, 'main');
  assert.equal(view.characters[0]?.voice_id, 'public-voice');
  assert.equal(view.characters[0]?.first_chapter, 1);
  assert.equal(view.characters[1]?.has_voice, true);
  assert.equal(view.characters[1]?.voice_id, null);
  assert.deepEqual(view.relations, [{
    from_id: readerCharacterId('b1', 'lu'), to_id: readerCharacterId('b1', 'shen'), label: '師徒',
  }]);
  assert.deepEqual(view.cast, { total: 3, voiced: 2 });
});

test('chapter view derives important characters from chapter dialogue', () => {
  const view = buildCharactersView({
    bookId: 'b1', candidate, ordinals, chapter: 2,
    brief: { status: 'ready', analysisIncomplete: false, updatedAt: null, brief },
    assignments: [], publicVoiceIds: new Set(),
  });
  assert.equal(view.view, 'chapter');
  assert.deepEqual(view.characters.map((item) => [item.id, item.dialogue_count, item.total_dialogue_count]),
    [[readerCharacterId('b1', 'lu'), 120, 120], [readerCharacterId('b1', 'passerby'), 1, 1]]);
  // Semantic subset is empty in this chapter, so the co-occurrence fallback
  // applies; the two kinds are never mixed in one list.
  const [from_id, to_id] = [readerCharacterId('b1', 'lu'), readerCharacterId('b1', 'passerby')].sort();
  assert.deepEqual(view.relations, [{ from_id, to_id, label: '同章对白' }]);
  assert.deepEqual(view.cast, { total: 2, voiced: 0 });
});

test('degraded list without a brief is sorted by dialogue with null tiers', () => {
  const view = buildCharactersView({
    bookId: 'b1', candidate, ordinals, chapter: null,
    brief: { status: 'not_triggered', analysisIncomplete: true, updatedAt: null, brief: null },
    assignments: [], publicVoiceIds: new Set(),
  });
  assert.deepEqual(view.characters.map((item) => item.id),
    ['shen', 'lu', 'passerby'].map((id) => readerCharacterId('b1', id)));
  assert.equal(view.brief_status, 'not_triggered');
  assert.equal(view.analysis_incomplete, true);
  assert.equal(view.brief_updated_at, null);
  assert.equal(view.characters[0]?.tier, null);
  assert.equal(view.characters[2]?.gender, null);
  assert.deepEqual(view.relations.map((item) => item.label), ['同章对白']);
});

test('brief generation queues once, stores ready, and does not retry after failure', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT, author TEXT, summary TEXT,
    content_hash TEXT, content_version INTEGER);
    CREATE TABLE chapters (id TEXT PRIMARY KEY, book_id TEXT, ordinal INTEGER);
    INSERT INTO books VALUES ('b1', '虛構書', '佚名', '', 'hash1', 1);
    INSERT INTO chapters VALUES ('c1', 'b1', 1), ('c2', 'b1', 2);`);
  let complete = true;
  const aiJobs = {
    getBriefSource: () => ({ id: 'rev1', read: () => candidate,
      complete, completedChapters: complete ? 2 : 1, totalChapters: 2 }),
  } as unknown as AiJobs;
  const settings = { getDefault: () => null, resolveModel: () => null };
  const book = { id: 'b1', contentHash: 'hash1', contentVersion: 1 } as Book;

  let calls = 0;
  const briefs = new CharacterBriefs(db, aiJobs, settings, async () => {
    calls += 1;
    return {
      characters: [{ character_id: 'shen', tier: 'main', identity: '醫館學徒' }],
      relations: [],
    };
  });
  // Reads never trigger paid generation.
  const untriggered = briefs.get(book);
  assert.equal(untriggered.status, 'not_triggered');
  assert.equal(untriggered.analysisIncomplete, false);
  assert.equal(untriggered.updatedAt, null);
  await briefs.idle();
  assert.equal(calls, 0);
  // Partial analysis cannot generate a formal brief either.
  complete = false;
  assert.equal(briefs.ensureByBookId('b1', true), false);
  const partial = briefs.get(book);
  assert.equal(partial.status, 'not_triggered');
  assert.equal(partial.analysisIncomplete, true);
  assert.equal(partial.updatedAt, null);
  complete = true;
  assert.equal(briefs.ensureByBookId('b1', true), true);
  await briefs.idle();
  assert.equal(calls, 1);
  const ready = briefs.get(book);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.analysisIncomplete, false);
  assert.ok(ready.updatedAt);
  assert.equal(ready.brief?.characters[0]?.identity, '醫館學徒');
  briefs.close();

  const failing = new CharacterBriefs(db, aiJobs, settings, async () => {
    calls += 1;
    throw new Error('model_unavailable');
  });
  assert.equal(failing.ensureByBookId('b1', true), true);
  await failing.idle();
  assert.equal(failing.get(book).status, 'failed');
  const before = calls;
  failing.get(book);
  await failing.idle();
  assert.equal(calls, before);
  failing.close();
  db.close();
});

test('pending brief resumes after restart and stale generations cannot overwrite', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT, author TEXT, summary TEXT,
    content_hash TEXT, content_version INTEGER);
    CREATE TABLE chapters (id TEXT PRIMARY KEY, book_id TEXT, ordinal INTEGER);
    INSERT INTO books VALUES ('b1', '虛構書', '佚名', '', 'hash1', 1);
    INSERT INTO chapters VALUES ('c1', 'b1', 1), ('c2', 'b1', 2);`);
  let revisionId = 'rev1';
  const aiJobs = {
    getBriefSource: () => ({ id: revisionId, read: () => candidate,
      complete: true, completedChapters: 2, totalChapters: 2 }),
  } as unknown as AiJobs;
  const settings = { getDefault: () => null, resolveModel: () => null };
  const book = { id: 'b1', contentHash: 'hash1', contentVersion: 1 } as Book;
  const output = (identity: string) => ({
    characters: [{ character_id: 'shen', tier: 'main', identity }], relations: [],
  });

  // Repeat triggers merge into the same-revision pending task: a second
  // forced click while the first attempt is in flight sends nothing more.
  let release!: (value: unknown) => void;
  const hung = new Promise<unknown>((resolve) => { release = resolve; });
  let calls = 0;
  const briefs = new CharacterBriefs(db, aiJobs, settings, async () => {
    calls += 1;
    return calls === 1 ? hung : output('新結果');
  });
  assert.equal(briefs.ensureByBookId('b1', true), true);
  const inFlight = briefs.get(book);
  assert.equal(inFlight.status, 'pending');
  assert.ok(inFlight.updatedAt);
  assert.equal(briefs.ensureByBookId('b1', true), true);
  assert.equal(briefs.ensureByBookId('b1', true), true);
  release(output('第一結果'));
  await briefs.idle();
  assert.equal(calls, 1);
  assert.equal(briefs.get(book).brief?.characters[0]?.identity, '第一結果');

  // A new revision supersedes: the hung old attempt finishing later must
  // not overwrite the newer generation's result.
  let releaseOld!: (value: unknown) => void;
  const hungOld = new Promise<unknown>((resolve) => { releaseOld = resolve; });
  const superseding = new CharacterBriefs(db, aiJobs, settings, async () => {
    calls += 1;
    return calls === 2 ? hungOld : output('新版結果');
  });
  assert.equal(superseding.ensureByBookId('b1', true), true);
  revisionId = 'rev2';
  assert.equal(superseding.ensureByBookId('b1', true), true);
  releaseOld(output('舊版結果'));
  await superseding.idle();
  assert.equal(superseding.get(book).brief?.characters[0]?.identity, '新版結果');
  superseding.close();
  briefs.close();
  revisionId = 'rev1';

  // A pending row proven unsent is resumed by a fresh instance.
  db.prepare(`UPDATE book_character_briefs
    SET status = 'pending', brief_json = NULL, revision_id = 'rev1', send_state = 'unsent'`).run();
  let recoverCalls = 0;
  const restarted = new CharacterBriefs(db, aiJobs, settings, async () => {
    recoverCalls += 1;
    return output('恢復結果');
  });
  // Reader reads of an existing pending row never resume it: repeated gets
  // dispatch nothing and change nothing; only recover() resumes, once.
  const pendingRow = db.prepare('SELECT * FROM book_character_briefs').get();
  assert.equal(restarted.get(book).status, 'pending');
  assert.equal(restarted.get(book).status, 'pending');
  await restarted.idle();
  assert.equal(recoverCalls, 0);
  assert.deepEqual(db.prepare('SELECT * FROM book_character_briefs').get(), pendingRow);
  assert.equal(restarted.recover(), 1);
  await restarted.idle();
  assert.equal(restarted.get(book).brief?.characters[0]?.identity, '恢復結果');
  restarted.close();
  db.close();
});

function briefFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT, author TEXT, summary TEXT,
    content_hash TEXT, content_version INTEGER);
    CREATE TABLE chapters (id TEXT PRIMARY KEY, book_id TEXT, ordinal INTEGER);
    INSERT INTO books VALUES ('b1', '虛構書', '佚名', '', 'hash1', 1);
    INSERT INTO chapters VALUES ('c1', 'b1', 1), ('c2', 'b1', 2);`);
  const aiJobs = {
    getBriefSource: () => ({ id: 'rev1', read: () => candidate,
      complete: true, completedChapters: 2, totalChapters: 2 }),
  } as unknown as AiJobs;
  const settings = { getDefault: () => null, resolveModel: () => null };
  const book = { id: 'b1', contentHash: 'hash1', contentVersion: 1 } as Book;
  const output = (identity: string) => ({
    characters: [{ character_id: 'shen', tier: 'main', identity }], relations: [],
  });
  return { db, aiJobs, settings, book, output };
}

test('a maybe-sent pending brief is failed as result_unknown on recovery, never resent', async () => {
  const { db, aiJobs, settings, book, output } = briefFixture();
  // First process: the request leaves (marker persisted) and then hangs,
  // simulating a crash after sending but before the result is stored.
  let sends = 0;
  const crashed = new CharacterBriefs(db, aiJobs, settings, async () => {
    sends += 1;
    return new Promise<unknown>(() => undefined);
  });
  assert.equal(crashed.ensureByBookId('b1', true), true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sends, 1);
  const marked = db.prepare('SELECT status, send_state FROM book_character_briefs').get() as
    { status: string; send_state: string };
  assert.deepEqual([marked.status, marked.send_state], ['pending', 'maybe_sent']);
  crashed.close();

  // Restart: recovery must not send a second request for the same brief.
  const restarted = new CharacterBriefs(db, aiJobs, settings, async () => {
    sends += 1;
    return output('重試結果');
  });
  assert.equal(restarted.recover(), 0);
  await restarted.idle();
  assert.equal(sends, 1);
  const row = db.prepare('SELECT status, error FROM book_character_briefs').get() as
    { status: string; error: string };
  assert.deepEqual([row.status, row.error], ['failed', 'result_unknown']);
  assert.equal(restarted.get(book).status, 'failed');

  // A deliberate regeneration is distinct from recovery.
  assert.equal(restarted.ensureByBookId('b1', true), true);
  await restarted.idle();
  assert.equal(sends, 2);
  assert.equal(restarted.get(book).brief?.characters[0]?.identity, '重試結果');
  restarted.close();
  db.close();
});

test('a rolled back completion cannot dispatch or leave a task for recovery', async () => {
  const { db, aiJobs, settings, book, output } = briefFixture();
  const source = aiJobs.getBriefSource(book.id)!;
  aiJobs.getBriefSource = () => ({ ...source, jobId: 'job' });
  let calls = 0;
  const briefs = new CharacterBriefs(db, aiJobs, settings, async () => { calls++; return output('简介'); });
  db.exec('BEGIN IMMEDIATE');
  briefs.schedule(book.id, 'job');
  assert.equal(briefs.get(book).status, 'pending');
  assert.equal(calls, 0);
  db.exec('ROLLBACK');
  await briefs.idle();
  assert.equal(briefs.recover(), 0);
  assert.equal(briefs.get(book).status, 'not_triggered');
  assert.equal(calls, 0);
  briefs.close();
  db.close();
});

test('an unreadable analysis fails the brief without sending or leaving it pending', async () => {
  const { db, aiJobs, settings, book } = briefFixture();
  const source = aiJobs.getBriefSource(book.id)!;
  aiJobs.getBriefSource = () => ({ ...source, read() { throw new Error('unable to read'); } });
  let calls = 0;
  const briefs = new CharacterBriefs(db, aiJobs, settings, async () => { calls++; });
  assert.equal(briefs.ensureByBookId(book.id), true);
  await briefs.idle();
  assert.equal(briefs.get(book).status, 'failed');
  assert.equal(calls, 0);
  assert.equal(briefs.recover(), 0);
  briefs.close();
  db.close();
});

test('failed regeneration keeps serving the previous brief', async () => {
  const { db, aiJobs, settings, book, output } = briefFixture();
  const briefs = new CharacterBriefs(db, aiJobs, settings, async () => output('原簡介'));
  assert.equal(briefs.ensureByBookId('b1', true), true);
  await briefs.idle();
  assert.equal(briefs.get(book).brief?.characters[0]?.identity, '原簡介');
  briefs.close();

  let release!: () => void;
  const failing = new CharacterBriefs(db, aiJobs, settings, async () => {
    await new Promise<void>((resolve) => { release = resolve; });
    throw new Error('model_unavailable');
  });
  assert.equal(failing.ensureByBookId('b1', true), true);
  // While the rerun is pending, readers still get the previous brief.
  const pending = failing.get(book);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.brief?.characters[0]?.identity, '原簡介');
  release();
  await failing.idle();
  const failed = failing.get(book);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.brief?.characters[0]?.identity, '原簡介');
  failing.close();
  db.close();
});

test('brief generation refuses ungranted external accounts before any model call', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT, author TEXT, summary TEXT,
    content_hash TEXT, content_version INTEGER);
    CREATE TABLE chapters (id TEXT PRIMARY KEY, book_id TEXT, ordinal INTEGER);
    INSERT INTO books VALUES ('b1', '虛構書', '佚名', '', 'hash1', 1);
    INSERT INTO chapters VALUES ('c1', 'b1', 1), ('c2', 'b1', 2);`);
  const aiJobs = {
    getBriefSource: () => ({ id: 'rev1', read: () => candidate,
      complete: true, completedChapters: 2, totalChapters: 2 }),
  } as unknown as AiJobs;
  const settings = {
    getDefault: () => ({ account_id: 'ext', model_id: 'm1' }),
    resolveModel: () => ({ baseUrl: 'https://example.invalid', apiKey: 'x', modelId: 'm1',
      structured: true, connectionKey: 'k1' }),
    checkBookAccess: () => false,
  };
  const briefs = new CharacterBriefs(db, aiJobs, settings);
  assert.equal(briefs.ensureByBookId('b1', true), true);
  await briefs.idle();
  const row = db.prepare('SELECT status, error FROM book_character_briefs').get() as
    { status: string; error: string };
  assert.deepEqual([row.status, row.error], ['failed', 'book_not_granted']);
  briefs.close();
  db.close();
});

test('characters endpoint requires auth, hides unreadable books, and never generates on read', async () => {
  const app = await startTestServer();
  try {
    const admin = await app.login('admin', 'test-admin-password');
    const kid = await app.login('kid', 'dev-password');
    const created = await app.request('/api/admin/books', auth(admin, jsonBody({
      title: '虛構書', chapters: [{ title: '一', text: '甲' }],
    })));
    assert.equal(created.status, 201);
    const { book } = await created.json() as { book: { id: string } };

    assert.equal((await app.request(`/api/books/${book.id}/characters`)).status, 401);
    assert.equal((await app.request('/api/books/nope/characters', auth(kid))).status, 404);
    // A reader without access to this book gets the same 404 shape.
    assert.equal((await app.request(`/api/books/${book.id}/characters`, auth(kid))).status, 404);
    const view = await app.request(`/api/books/${book.id}/characters`, auth(admin));
    assert.equal(view.status, 200);
    const viewBody = await view.json() as {
      brief_status: string; analysis_incomplete: boolean; brief_updated_at: string | null;
    };
    assert.equal(viewBody.brief_status, 'not_triggered');
    assert.equal(viewBody.analysis_incomplete, true);
    assert.equal(viewBody.brief_updated_at, null);
    // The read created no brief row and queued no paid generation.
    assert.equal(app.db.prepare('SELECT count(*) AS n FROM book_character_briefs')
      .get()!.n, 0);

    // The retired route is unavailable. The admin prefix still rejects readers.
    assert.equal((await app.request(`/api/admin/ai/books/${book.id}/character-brief`,
      auth(kid, { method: 'POST' }))).status, 403);
    assert.equal((await app.request(`/api/admin/ai/books/${book.id}/character-brief`,
      auth(admin, { method: 'POST' }))).status, 404);
  } finally {
    await app.close();
  }
});

// Real model path (no injected generator) against a mocked provider fetch.
function modelFixture(accountId: string, granted: () => boolean) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT, author TEXT, summary TEXT,
    content_hash TEXT, content_version INTEGER);
    CREATE TABLE chapters (id TEXT PRIMARY KEY, book_id TEXT, ordinal INTEGER);
    INSERT INTO books VALUES ('b1', '虛構書', '佚名', '', 'hash1', 1);
    INSERT INTO chapters VALUES ('c1', 'b1', 1), ('c2', 'b1', 2);`);
  initAiUsage(db);
  const aiJobs = {
    getBriefSource: () => ({ id: 'rev1', read: () => candidate,
      complete: true, completedChapters: 2, totalChapters: 2 }),
  } as unknown as AiJobs;
  const settings = {
    getModels: () => [{ account_id: accountId, model_id: 'm1', enabled: true }],
    getDefault: () => ({ account_id: accountId, model_id: 'm1' }),
    resolveModel: () => ({ baseUrl: 'https://example.invalid', apiKey: 'x', modelId: 'm1',
      structured: true, connectionKey: 'k1' }),
    checkBookAccess: () => granted(),
  };
  const book = { id: 'b1', contentHash: 'hash1', contentVersion: 1 } as Book;
  return { db, aiJobs, settings, book };
}

function providerResponse(content: string) {
  return new Response(JSON.stringify({
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 },
  }), { headers: { 'content-type': 'application/json' } });
}

test('revoking the grant while waiting for the account slot sends nothing', async () => {
  let granted = true;
  const { db, aiJobs, settings, book } = modelFixture('revoke-acct', () => granted);
  let fetches = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetches += 1; return providerResponse('{}'); };
  try {
    deferAiAccount('revoke-acct', Date.now() + 180);
    const briefs = new CharacterBriefs(db, aiJobs, settings);
    assert.equal(briefs.ensureByBookId('b1', true), true);
    granted = false;
    await briefs.idle();
    assert.equal(fetches, 0);
    const row = db.prepare('SELECT status, error FROM book_character_briefs').get() as
      { status: string; error: string };
    assert.deepEqual([row.status, row.error], ['failed', 'book_not_granted']);
    assert.equal(briefs.get(book).status, 'failed');
    briefs.close();
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('a cooling model is not sent to', async () => {
  const { db, aiJobs, settings } = modelFixture('cool-acct', () => true);
  coolModel(settings, { accountId: 'cool-acct', modelId: 'm1', configId: 'k1' },
    { until: Date.now() + 60_000, reason: 'rate_limit', accountWide: false });
  let fetches = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetches += 1; return providerResponse('{}'); };
  try {
    const briefs = new CharacterBriefs(db, aiJobs, settings);
    assert.equal(briefs.ensureByBookId('b1', true), true);
    await briefs.idle();
    assert.equal(fetches, 0);
    const row = db.prepare('SELECT status, error FROM book_character_briefs').get() as
      { status: string; error: string };
    assert.deepEqual([row.status, row.error], ['failed', 'model_unavailable']);
    briefs.close();
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('double trigger while waiting for the account slot sends once', async () => {
  const { db, aiJobs, settings, book } = modelFixture('double-acct', () => true);
  let fetches = 0;
  const originalFetch = globalThis.fetch;
  const originalInterval = process.env.PBS_AI_MIN_START_INTERVAL_MS;
  process.env.PBS_AI_MIN_START_INTERVAL_MS = '0';
  globalThis.fetch = async () => {
    fetches += 1;
    return providerResponse(JSON.stringify({
      characters: [{ character_id: 'shen', tier: 'main', identity: '醫館學徒' }], relations: [],
    }));
  };
  try {
    deferAiAccount('double-acct', Date.now() + 180);
    const briefs = new CharacterBriefs(db, aiJobs, settings);
    assert.equal(briefs.ensureByBookId('b1', true), true);
    assert.equal(briefs.ensureByBookId('b1', true), true);
    assert.equal(briefs.ensureByBookId('b1', true), true);
    await briefs.idle();
    assert.equal(fetches, 1);
    assert.equal(briefs.get(book).status, 'ready');
    briefs.close();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalInterval === undefined) delete process.env.PBS_AI_MIN_START_INTERVAL_MS;
    else process.env.PBS_AI_MIN_START_INTERVAL_MS = originalInterval;
    db.close();
  }
});

test('a superseded generation waiting for the slot sends nothing', async () => {
  const { db, aiJobs, settings } = modelFixture('stale-acct', () => true);
  let fetches = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetches += 1; return providerResponse('{}'); };
  try {
    deferAiAccount('stale-acct', Date.now() + 180);
    const briefs = new CharacterBriefs(db, aiJobs, settings);
    assert.equal(briefs.ensureByBookId('b1', true), true);
    // A newer enqueue (generation bump) wins while this attempt waits;
    // the stale attempt must refuse at send time, not fetch.
    db.prepare('UPDATE book_character_briefs SET generation = generation + 1').run();
    await briefs.idle();
    assert.equal(fetches, 0);
    const row = db.prepare('SELECT status, send_state FROM book_character_briefs').get() as
      { status: string; send_state: string };
    assert.deepEqual([row.status, row.send_state], ['pending', 'unsent']);
    briefs.close();
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('usage detail is recorded once for success and for unparseable output', async () => {
  const { db, aiJobs, settings, book } = modelFixture('usage-acct', () => true);
  const contents = [
    JSON.stringify({ characters: [{ character_id: 'shen', tier: 'main', identity: '醫館學徒' }], relations: [] }),
    'not json',
  ];
  const originalFetch = globalThis.fetch;
  const originalInterval = process.env.PBS_AI_MIN_START_INTERVAL_MS;
  process.env.PBS_AI_MIN_START_INTERVAL_MS = '0';
  globalThis.fetch = async () => providerResponse(contents.shift()!);
  try {
    const briefs = new CharacterBriefs(db, aiJobs, settings);
    assert.equal(briefs.ensureByBookId('b1', true), true);
    await briefs.idle();
    assert.equal(briefs.get(book).status, 'ready');
    assert.equal(briefs.ensureByBookId('b1', true), true);
    await briefs.idle();
    assert.equal(briefs.get(book).status, 'failed');
    const calls = db.prepare(`SELECT source, status, error, input_tokens, output_tokens, total_tokens
      FROM ai_usage_calls ORDER BY id`).all();
    assert.deepEqual(calls.map((row) => ({ ...row })), [
      { source: 'character_brief', status: 'succeeded', error: null,
        input_tokens: 11, output_tokens: 2, total_tokens: 13 },
      { source: 'character_brief', status: 'failed', error: 'invalid_output',
        input_tokens: 11, output_tokens: 2, total_tokens: 13 },
    ]);
    const monthly = db.prepare('SELECT total_tokens, calls FROM ai_usage').get() as
      { total_tokens: number; calls: number };
    assert.deepEqual([monthly.total_tokens, monthly.calls], [26, 2]);
    briefs.close();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalInterval === undefined) delete process.env.PBS_AI_MIN_START_INTERVAL_MS;
    else process.env.PBS_AI_MIN_START_INTERVAL_MS = originalInterval;
    db.close();
  }
});


test('ready brief serves semantic relations and a character outside the brief can still change voice', async t => {
  const app = await startTestServer();
  t.after(() => app.close());
  const admin = await app.login('admin', 'test-admin-password');
  const reader = await app.login('teen', 'dev-password');
  const book = seedCharacterBook(app.db);
  const job = `fixture-${book.id}`;
  // Publish the seeded complete analysis, then rebind the cast to it.
  const published = await app.request(`/api/admin/ai/jobs/${job}/result`,
    auth(admin, jsonBody({ publish: true, patch: {} }, { method: 'PUT' })));
  assert.equal(published.status, 200);
  const { revision } = await published.json() as { revision: { id: string } };
  const cast = app.bookCast.saveDraft(book.id, {
    content_version: book.contentVersion ?? 1, analysis_revision_id: revision.id,
    narration_voice_id: 'zh-male-1', fallback: 'sentence',
    assignments: [
      { character_id: `${job}:1`, voice_id: 'zh-female-1' },
      { character_id: `${job}:2`, voice_id: 'zh-male-1' },
      { character_id: `${job}:3`, voice_id: 'zh-male-1' },
    ],
  }, { publish: true });
  assert.ok(cast.cast_revision_id);
  // Seeded ready brief: 林小满/周屿 with a semantic relation; 陈伯 (job:3)
  // is deliberately outside the brief.
  const briefRow = (status: string, briefJson: string | null) => app.db.prepare(
    `INSERT INTO book_character_briefs (book_id, content_hash, content_version, revision_id,
       status, brief_json, error, updated_at, generation, input_completed)
     SELECT id, content_hash, content_version, ?, ?, ?, NULL, '2026-12-23T00:00:00.000Z', 1, 3
     FROM books WHERE id = ?
     ON CONFLICT (book_id, content_hash, content_version)
     DO UPDATE SET status = excluded.status, brief_json = excluded.brief_json,
       revision_id = excluded.revision_id, input_completed = excluded.input_completed`)
    .run(revision.id, status, briefJson, book.id);
  const path = `/api/books/${book.id}/characters`;

  // Pending brief: repeated reader GETs dispatch nothing and change nothing.
  briefRow('pending', null);
  const pendingBefore = app.db.prepare('SELECT * FROM book_character_briefs').get();
  const changesBefore = app.db.prepare('SELECT total_changes() AS n').get()!.n;
  for (let i = 0; i < 2; i++) {
    const view = await app.request(path, auth(reader));
    assert.equal(view.status, 200);
    assert.equal((await view.json() as { brief_status: string }).brief_status, 'pending');
  }
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(app.db.prepare('SELECT * FROM book_character_briefs').get(), pendingBefore);
  assert.equal(app.db.prepare('SELECT total_changes() AS n').get()!.n, changesBefore);
  assert.equal(app.db.prepare(
    "SELECT count(*) AS n FROM ai_usage_calls WHERE source = 'character_brief'").get()!.n, 0);

  briefRow('ready', JSON.stringify({
    brief_version: 1,
    characters: [
      { character_id: `${job}:1`, tier: 'main', identity: '渔村少女', intro: null },
      { character_id: `${job}:2`, tier: 'main', identity: '邻家少年', intro: null },
    ],
    relations: [{ from_id: `${job}:1`, to_id: `${job}:2`, label: '青梅竹马' }],
  }));
  const view = await app.request(path, auth(reader));
  assert.equal(view.status, 200);
  const body = await view.json() as {
    brief_status: string;
    characters: { id: string; name: string; tier: string | null }[];
    relations: { from_id: string; to_id: string; label: string }[];
  };
  assert.equal(body.brief_status, 'ready');
  const byName = new Map(body.characters.map(item => [item.name, item]));
  assert.equal(byName.get('林小满')!.id, readerCharacterId(book.id, `${job}:1`));
  assert.equal(byName.get('陈伯')!.tier, null);
  assert.deepEqual(body.relations, [{
    from_id: byName.get('林小满')!.id, to_id: byName.get('周屿')!.id, label: '青梅竹马',
  }]);
  assert.ok(!JSON.stringify(body).includes(job));

  // Temporary voice for 陈伯, who is outside the brief, through the real
  // plan/speak HTTP path using the same public id the characters view gave.
  const chapter = app.db.prepare('SELECT text FROM chapters WHERE book_id = ? AND ordinal = 1')
    .get(book.id) as { text: string };
  const scope = { playback_id: randomUUID(), content_version: book.contentVersion ?? 1,
    chapter_ordinal: 1, source: 'text', start: 0, end: chapter.text.length };
  const send = (suffix: string, payload: unknown) => app.request(
    `/api/books/${book.id}/book-cast/${suffix}`, auth(reader, jsonBody(payload)));
  const planResponse = await send('plan', { ...scope, plan_protocol: 1 });
  assert.equal(planResponse.status, 200, await planResponse.clone().text());
  const plan = await planResponse.json() as {
    cast_revision_id: string; plan_revision_id: string; manifest_id: string;
    parts: { start: number; end: number; character_id: string | null }[];
  };
  const chen = byName.get('陈伯')!;
  const part = plan.parts.find(item => item.character_id === chen.id);
  assert.ok(part, 'plan exposes 陈伯 under the characters-view public id');
  const speak = await send('speak', {
    ...scope, start: part.start, end: part.end, sentence_start: part.start, rate: 1,
    cast_revision_id: plan.cast_revision_id, plan_revision_id: plan.plan_revision_id,
    manifest_id: plan.manifest_id,
    temporary_voice_id: 'zh-female-1', temporary_character_id: chen.id,
  });
  assert.equal(speak.status, 200, await speak.clone().text());
  assert.equal(speak.headers.get('x-pbs-audio-source'), 'live');
  assert.ok((await speak.arrayBuffer()).byteLength > 0);
});
