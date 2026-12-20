import assert from 'node:assert/strict';
import { test } from 'node:test';
import { castCandidates, matchCast, type CastCandidate } from '../src/analysis/cast-suggestions.ts';
import type { AiDialogue } from '../src/analysis/ai-jobs.ts';
import type { BookCastAdminDto } from '../src/tts/book-cast.ts';
import type { TtsCandidate } from '../src/tts/managed-settings.ts';

const book = (...ids: string[]): BookCastAdminDto => ({
  book_id: 'book', content_version: 1, analysis_revision_id: 'progressive:job', cast_revision_id: null,
  ready: false, reason: 'cast_not_published', analyzed_chapters: [1], chapter_results: [], voice_options: [],
  characters: ids.map(id => ({ id, name: id, gender: 'male', aliases: [], age: null, evidence: [], personality: [], confidence: null })),
});
const voice = (id: string, sources = [id], gender = 'male'): CastCandidate => ({
  id, sources: new Set(sources), gender, free: true, group: sources.length > 1,
});
const lines = (...ids: string[]) => ids.map(characterId => ({ characterId }) as AiDialogue);

test('three men and a narrator get four distinct voices, independent of catalog order', () => {
  const data = book('a', 'b', 'c');
  const voices = ['A','B','C','D'].map(id => voice(id));
  const result = matchCast(data, voices, [lines('a', 'b', 'c', 'b')]);
  assert.equal(result.suggested?.narration_voice_id, 'A');
  assert.deepEqual(result.suggested?.assignments.map(x => x.voice_id), ['C','B','D']);
  assert.deepEqual(matchCast(data, voices.reverse(), [lines('a','b','c','b')]), result);
});

test('retains deliberate narrator and pinned voice, avoids aliases and overlapping groups, permits reuse under scarcity', () => {
  const data = book('first', 'pinned', 'other', 'unknown', 'new');
  data.characters[3].gender = null;
  data.published = { id: 'existing', updated_at: '', content_version: 1, analysis_revision_id: 'progressive:job',
    fallback: 'hold', stale_reason: null, narration_voice_id: 'N', assignments: [
      { character_id: 'first', voice_id: null }, { character_id: 'pinned', voice_id: 'A' },
    ] };
  const voices = [voice('N'), voice('A'), voice('B', ['A']), voice('G', ['A','C']), voice('D'), voice('Z',['E','F'])];
  const result = matchCast(data, voices, [lines('pinned','other','new','other')]);
  assert.equal(result.suggested?.fallback, 'hold');
  assert.deepEqual(result.suggested?.assignments.map(x => [x.character_id,x.voice_id]),
    [['first',null],['pinned','A'],['other','Z'],['new','D']]);
  assert.match(result.match_notes[3].reasons.join(), /待匹配/);
  const scarce = matchCast(data, voices.slice(0,2), [lines('pinned','other')]);
  assert.equal(scarce.suggested?.assignments[2].voice_id, 'A');
  assert.match(scarce.match_notes[2].reasons.join(), /同章/);
});

test('no 120 voice cap, invalidated bindings are flagged and never silently replaced', () => {
  const data = book('a','b');
  data.draft = { id:'draft', updated_at:'', stale_reason:null, analysis_revision_id:'progressive:job', content_version:1,
    narration_voice_id:'0', assignments:[{ character_id:'a',voice_id:'missing' }], fallback:'sentence' };
  const result = matchCast(data, [...Array.from({length:121},(_,i)=>voice(String(i),[String(i)],'female')),voice('last')], []);
  assert.deepEqual(result.suggested?.assignments.map(a => a.voice_id), ['missing','last']);
  assert.match(result.match_notes[0].reasons.join(), /核对/);
});

test('paid alternatives never displace an eligible free voice solely to avoid repetition', () => {
  const data = book('lead');
  const result = matchCast(data, [voice('A'), { ...voice('B'), free: false }], []);
  assert.equal(result.suggested?.narration_voice_id, 'A');
  assert.equal(result.suggested?.assignments[0].voice_id, 'A');
  assert.match(result.match_notes[0].reasons.join(), /旁白同声/);
});

test('all potential group members must be eligible and private provider keys never enter suggestions', () => {
  const data = book('a');
  const candidate = (id: string, gender = 'male') => ({ account:{ id, local:true, allowStorage:true },
    voice:{ provider:'qwen',providerVoiceId:'private-source',language:'zh',gender }, connection:{} }) as TtsCandidate;
  const entries = new Map([['allowed',[candidate('one'),candidate('two')]],['mixed',[candidate('one'),candidate('two','female')]],
    ['denied',[candidate('one'),candidate('denied')]],['foreign',[candidate('one')]]]);
  data.voice_options = [...entries.keys()].map(id => ({ id, label:id, language:id === 'foreign'?'en':'zh-CN', gender:'male', provider:'group',kind:'group' }));
  const options = castCandidates(data, 'zh', { canSendBook: (_,id) => id !== 'denied',
    resolveTarget: id => ({ group:null, candidates:entries.get(id)!,formats:[],max_text_codepoints:240 }) });
  assert.deepEqual(options.map(o=>[o.id,o.gender,o.sources.size]), [['allowed','male',1],['mixed','unknown',1]]);
  const reply = matchCast(data,options,[]);
  assert.equal(reply.suggested?.assignments[0].voice_id,'allowed');
  assert.doesNotMatch(JSON.stringify(reply), /private-source/);
});
