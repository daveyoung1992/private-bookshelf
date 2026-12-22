import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CharacterBriefs, validateBrief } from '../src/analysis/character-briefs.ts';
import { buildCharactersView } from '../src/routes/characters.ts';
import type { AiCandidate, AiJobs } from '../src/analysis/ai-jobs.ts';
import type { Book } from '../src/types.ts';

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
    candidate, chapterOrdinals: ordinals, chapter: null,
    briefStatus: 'ready', brief,
    assignments: [
      { character_id: 'shen', voice_id: 'public-voice' },
      { character_id: 'lu', voice_id: 'hidden-group' },
      { character_id: 'passerby', voice_id: null },
    ],
    publicVoiceIds: new Set(['public-voice']),
  });
  assert.equal(view.view, 'book');
  assert.deepEqual(view.characters.map((item) => item.id), ['shen', 'lu']);
  assert.equal(view.characters[0]?.voice_id, 'public-voice');
  assert.equal(view.characters[0]?.first_chapter, 1);
  assert.equal(view.characters[1]?.has_voice, true);
  assert.equal(view.characters[1]?.voice_id, null);
  assert.deepEqual(view.relations, [{ from_id: 'lu', to_id: 'shen', label: '師徒' }]);
  assert.deepEqual(view.cast, { total: 3, voiced: 2 });
});

test('chapter view derives important characters from chapter dialogue', () => {
  const view = buildCharactersView({
    candidate, chapterOrdinals: ordinals, chapter: 2,
    briefStatus: 'ready', brief, assignments: [], publicVoiceIds: new Set(),
  });
  assert.equal(view.view, 'chapter');
  assert.deepEqual(view.characters.map((item) => [item.id, item.dialogue_count, item.total_dialogue_count]),
    [['lu', 120, 120]]);
  assert.deepEqual(view.relations, []);
  assert.deepEqual(view.cast, { total: 1, voiced: 0 });
});

test('degraded list without a brief is sorted by dialogue with null tiers', () => {
  const view = buildCharactersView({
    candidate, chapterOrdinals: ordinals, chapter: null,
    briefStatus: 'pending', brief: null, assignments: [], publicVoiceIds: new Set(),
  });
  assert.deepEqual(view.characters.map((item) => item.id), ['shen', 'lu', 'passerby']);
  assert.equal(view.characters[0]?.tier, null);
  assert.equal(view.characters[2]?.gender, null);
  assert.deepEqual(view.relations, []);
});

test('brief generation queues once, stores ready, and does not retry after failure', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT, author TEXT, summary TEXT,
    content_hash TEXT, content_version INTEGER);
    CREATE TABLE chapters (id TEXT PRIMARY KEY, book_id TEXT, ordinal INTEGER);
    INSERT INTO books VALUES ('b1', '虛構書', '佚名', '', 'hash1', 1);
    INSERT INTO chapters VALUES ('c1', 'b1', 1), ('c2', 'b1', 2);`);
  const aiJobs = {
    getPublishedRevision: () => ({ id: 'rev1', read: () => candidate }),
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
  assert.equal(briefs.get(book).status, 'pending');
  await briefs.idle();
  assert.equal(calls, 1);
  const ready = briefs.get(book);
  assert.equal(ready.status, 'ready');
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
