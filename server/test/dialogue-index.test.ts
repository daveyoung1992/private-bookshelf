import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { analyzeChapter, readingInputs, type AiChunkCandidate } from '../src/analysis/ai-provider.ts';
import { readVerifiedHints } from '../src/analysis/reading-hints.ts';
import { compileChapterPlan } from '../src/tts/reading-plan.ts';
import { chapterTargets, type Target } from '../src/analysis/dialogue-index.ts';

const make = (text: string) => ({ id: 'fixture', ordinal: 1, title: '桥', content_hash: 'hash', text });
const reading = { breaks: [], pronunciations: [], expressions: [] };
const model = { modelId: 'fixture', baseUrl: 'https://example.invalid/v1' };
function simulate(t: TestContext, decide: (items: (Target & { text: string })[], repair: boolean) => unknown[]) {
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const msg = JSON.parse(JSON.parse(String(init.body)).messages[1].content);
    const dialogue = decide(msg.dialogueTargets, !msg.passages);
    const output = { characters: msg.passages?.[0]?.text.includes('小禾') ? [{ name: '小禾', evidence: [{passage:1,quote:'小禾'}] }] : [], dialogue, reading };
    return Response.json({choices:[{message:{content:JSON.stringify(output)}}],usage:{prompt_tokens:2,completion_tokens:1,total_tokens:3}});
  });
}

test('one numbered speaker owns a three-paragraph reply across requests, checkpoints and speech clips', async t => {
  const speech = ['我从前住在这里。'.repeat(80), '那时河面上还有桥。'.repeat(100), '后来洪水来了。'.repeat(80)].join('\n　　');
  const chapter = make(`小禾停下脚步。“你记得吗？”\n“${speech}”\n树影摇动。`);
  const slices = readingInputs(chapter).flatMap(i => i.dialogueSlices ?? []);
  const reply = slices.filter(s => s.start >= chapter.text.indexOf(speech));
  assert.ok(reply.length >= 4);
  assert.equal(new Set(reply.map(s => s.turnId)).size, 1);
  assert.equal(reply.map(s => s.text).join('').replace(/\s/gu, ''), speech.replace(/\s/gu, ''));
  const sent: string[] = [];
  simulate(t, targets => targets.map(({ id, text }) => {
    sent.push(text);
    return { id, speaker: '小禾', tags: ['轻声'] };
  }));
  const saved = new Map<number, AiChunkCandidate>();
  const run = () => analyzeChapter({ chapter, model, signal: new AbortController().signal,
    checkpoint: { get: index => structuredClone(saved.get(index)), save: (i,c) => saved.set(i, structuredClone(c)) } });
  const result = await run();
  assert.ok(result.usage.calls >= 3);
  assert.deepEqual(sent, ['你记得吗？', speech]);
  assert.equal(result.dialogue[1]!.quote, speech);
  const replay = await run();
  assert.equal(replay.usage.calls, 0);
  assert.deepEqual(replay.reading, result.reading);
  const expressions = result.reading.flatMap(c => readVerifiedHints(chapter,c).expressions ?? []);
  const parts = compileChapterPlan({ ...chapter, expressions,
    dialogue: result.dialogue.map(d => ({...d,characterId:d.character_name})) }).parts;
  const { start, end } = result.dialogue[1]!;
  const clips = parts.filter(p => p.source === 'text' && p.end > start && p.start < end);
  assert.ok(clips.length > 3);
  assert.ok(clips.every(p => p.character_id === '小禾' && p.expression?.volume === 'soft'));
  assert.equal(clips.map(p => chapter.text.slice(p.start,p.end)).join('').replace(/\s/gu,''), speech.replace(/\s/gu,''));
});

test('missing, conflicting and unknown IDs share one bounded repair, narration and resolved IDs stay fixed', async t => {
  const chapter = make('小禾回头：“走！”\n“走！”\n“你呢？”\n“别急。”\n所谓“风景”。');
  let calls = 0;
  simulate(t, (items, repair) => {
    calls++;
    if (repair) {
      assert.deepEqual(items.map(x=>x.text), ['走！','你呢？','别急。']);
      return [{id:items[0]!.id,speaker:'小禾',tags:['轻声']}, {id:999,speaker:'伪造'}];
    }
    const [a,,b,c,d] = items.map(x=>x.id);
    return [{id:a,speaker:'小禾'}, {id:b,speaker:null}, {id:c,speaker:'乙'}, {id:c,speaker:'丙'}, {id:d,kind:'narration'}];
  });
  const result = await analyzeChapter({ chapter, model, signal: new AbortController().signal });
  assert.equal(calls, 2);
  assert.equal(result.usage.total_tokens, 6);
  assert.deepEqual(result.dialogue.map(d=>d.character_name), ['小禾','小禾',null,null]);
  assert.equal(result.reading[0]!.expressions![0]!.start,result.dialogue[1]!.start);
});

test('a missing long turn uses one excerpt for repair and retains the exact full range', async t => {
  const speech = '沿着石阶往山上走。'.repeat(500);
  const chapter = make('小禾：“' + speech + '”');
  let repairs = 0;
  simulate(t, (items, repair) => {
    if (items.length) assert.ok(items[0]!.text.length < speech.length);
    if (!repair) return [];
    repairs++;
    return [{ id: items[0]!.id, speaker:'小禾', tags:['慢速'] }];
  });
  const result = await analyzeChapter({chapter,model,signal:new AbortController().signal});
  assert.equal(repairs,1);
  assert.equal(result.usage.calls,readingInputs(chapter).length+1);
  assert.equal(result.dialogue.length,1);
  assert.equal(result.dialogue[0]!.quote,speech);
  assert.equal(result.dialogue[0]!.character_name,'小禾');
  assert.ok(result.reading.every(chunk=>chunk.expressions?.some(e=>e.expression.speed==='slow')));
});

test('context is not selectable as a speaker; structural unquoted turns keep their own IDs', () => {
  const chapter = make('几人停下脚步，小禾问道：“什么？”\n— A short answer.\nAlex: Yes.\n天亮了。');
  const targets = [...chapterTargets(chapter.text,readingInputs(chapter)).values()].flat();
  assert.deepEqual(targets.map(t=>chapter.text.slice(t.start,t.end)),['什么？','A short answer.','Yes.']);
});
