import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { AiSettings } from '../src/analysis/ai-settings.ts';
import { initAiUsage } from '../src/analysis/ai-usage.ts';
import { CastSuggestions } from '../src/analysis/cast-suggestions.ts';
import type { BookCastAdminDto } from '../src/tts/book-cast.ts';

test('cast suggestions offer a draft, apply validated AI recommendations, and preserve confirmed roles', async (t) => {
  using db = new DatabaseSync(':memory:');
  const settings = new AiSettings(db, { PBS_AI_ACCOUNTS: JSON.stringify([{
    id: 'matching', label: 'Matching fixture', base_url: 'http://127.0.0.1:9130/v1', local: true,
    models: [{ id: 'suggestion-model', label: 'Suggestion fixture', structured: true }],
  }]) });
  settings.setDefault({ account_id: 'matching', model_id: 'suggestion-model' });
  initAiUsage(db);
  const suggestions = new CastSuggestions(db, settings);
  const data: BookCastAdminDto = {
    book_id: 'book', content_version: 1, analysis_revision_id: 'partial-revision', cast_revision_id: 'cast',
    ready: true, reason: null, analyzed_chapters: [1], chapter_results: [{ chapter_ordinal: 1, analysis_ready: true, ready: true, reason: null }],
    characters: [
      { id: 'old', name: 'Lin', gender: 'female', age: 'adult', aliases: [], personality: [], evidence: [], confidence: null },
      { id: 'new', name: 'Yan', gender: 'male', age: 'child', aliases: [], personality: ['quiet'], evidence: [], confidence: null },
      { id: 'another', name: 'He', gender: 'unknown', age: null, aliases: [], personality: [], evidence: [], confidence: null },
    ],
    voice_options: [
      { id: 'narrator', label: 'Narrator', kind: 'voice', language: 'zh-CN', gender: 'neutral' },
      { id: 'woman', label: 'Woman', kind: 'group', language: 'zh-CN', gender: 'female' },
      { id: 'man', label: 'Man', kind: 'voice', language: 'zh-CN', gender: 'male' },
    ],
    published: { id: 'cast', updated_at: '2026-01-01T00:00:00.000Z', stale_reason: null,
      content_version: 1, analysis_revision_id: 'partial-revision', narration_voice_id: 'narrator', fallback: 'hold',
      assignments: [{ character_id: 'old', voice_id: 'woman' }] },
  };
  const request = t.mock.method(globalThis, 'fetch', async (_url: string, input: RequestInit) => {
    const payload = JSON.parse(String(input.body));
    assert.doesNotMatch(payload.messages[1].content, /"id":"old"|evidence/);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ assignments: [
      { character_id: 'new', voice_id: 'woman' }, { character_id: 'old', voice_id: 'man' },
      { character_id: 'another', voice_id: 'unavailable' },
    ] }) } }], usage: { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 } });
  });
  try {
    const initial = suggestions.get(data, true);
    assert.equal(initial.source, 'metadata');
    assert.equal(initial.pending, true);
    assert.equal(initial.suggested?.assignments?.find(({ character_id }) => character_id === 'new')?.voice_id, 'man');
    let final = initial;
    for (let i = 0; i < 30 && final.pending; i++) {
      await delay(10);
      final = suggestions.get(data);
    }
    assert.equal(final.pending, false);
    assert.equal(final.source, 'ai');
    assert.equal(request.mock.callCount(), 1);
    assert.deepEqual(final.suggested?.assignments, [
      { character_id: 'old', voice_id: 'woman' }, { character_id: 'new', voice_id: 'woman' },
      { character_id: 'another', voice_id: null },
    ]);
  } finally { suggestions.close(); }
});
