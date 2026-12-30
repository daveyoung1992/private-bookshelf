import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { createDatabase, getBookContentIdentity, withImmediateTransaction } from '../src/db.ts';
import { createBook } from '../src/admin.ts';
import { loadConfig } from '../src/config.ts';
import { AiJobs, type AiJobSettings } from '../src/analysis/ai-jobs.ts';
import { initChapterHeads, coverage } from '../src/analysis/chapter-heads.ts';

function setup(t: TestContext, size=1000) {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:', PBS_DEMO_MODE:'1' }));
  const book = createBook(db,{ title:'群山', chapters:Array.from({ length:size }, (_,i) => ({ title:`章${i+1}`,text:'山风吹来。' })) });
  const admin = String(db.prepare("SELECT id FROM users WHERE role='admin'").get()!.id);
  const settings: AiJobSettings = {getDefault:()=>({account_id:'local',model_id:'test'}),
    resolveModel:()=>({baseUrl:'https://example.invalid',apiKey:'stub',structured:true,connectionKey:'local',modelId:'test'})};
  const calls:number[]=[];
  const complete:string[]=[];
  const names=new Map<number,string>();
  const genders=new Map<number,'female'|'male'>();
  const jobs = new AiJobs(db,settings,{
    analyzeChapter:async ({chapter,beforeRequest})=>{
      beforeRequest(); calls.push(chapter.ordinal);
      const span={start:0,end:chapter.text.length,quote:chapter.text};
      const name=names.get(chapter.ordinal) ?? `旅客${chapter.ordinal}`;
      return { characters:[{name,aliases:[],gender:genders.get(chapter.ordinal) ?? null,age:null,personality:[],confidence:null,evidence:[span]}],
        dialogue:[{...span,character_name:name}],usage:{calls:1} };
    },
    onAnalysisComplete:(_,id)=>complete.push(id),
  });
  t.after(()=>{jobs.close();db.close();});
  const identity=getBookContentIdentity(db,book.id)!;
  const run=async (start:number,end=start,mode:'missing'|'rebuild'='missing')=>{
    const task=jobs.startTarget(book.id,admin,{ranges:[{start,end}],mode,request_id:randomUUID(),
      analysis_base:`${identity.content_version}:${identity.content_hash}`});
    for(let n=0;n<1500;n++) {
      const row=jobs.get(task.id)!;
      if(row.status==='ready') return row;
      if(row.status==='failed') assert.fail(row.error ?? 'failed');
      await wait(5);
    }
    throw Error(`pending ${JSON.stringify(jobs.get(task.id))}`);
  };
  const read=()=>jobs.getCastAnalysis(book.id)!;
  return {db,book,jobs,calls,complete,names,genders,run,read,admin};
}

test('independent chapter heads preserve sparse coverage, history and role IDs across replacement', async t=>{
  const {db,book,jobs,calls,complete,names,run,read}=setup(t);
  const first=await run(500);
  assert.deepEqual(calls,[500]);
  const before=read();
  const original=before.read().characters[0]!;
  assert.equal(first.totalChapters,1);
  assert.equal(jobs.getBriefSource(book.id)?.complete,false);
  await run(1,4);
  await run(50,100);
  const summary=coverage(db,book.id);
  assert.equal(summary.completed,56); assert.equal(summary.total,1000);
  assert.equal(summary.complete,false); assert.equal(complete.length,0);
  const retry=await run(50,52);
  assert.equal(retry.completedChapters,3);
  assert.equal(jobs.result(retry.id)?.candidate.dialogue.length,3);
  assert.equal(calls.length,56);
  const id=read().read().characters.find(c=>c.name==='旅客52')!.id;
  names.set(500,'新人物');
  await run(500,500,'rebuild');
  const updated=read().read();
  assert.equal(updated.characters.length,56);
  assert.equal(updated.characters.find(c=>c.name==='旅客52')!.id,id);
  assert.equal(updated.characters.some(c=>c.id===original.id),false);
  assert.equal(before.read().characters[0]!.name,'旅客500');
  assert.equal(jobs.result(first.id)?.candidate.characters[0]!.name,'旅客500');
  assert.equal(coverage(db,book.id).completed,56);
  assert.equal(calls.length,57);
  withImmediateTransaction(db,()=>initChapterHeads(db));
  assert.deepEqual(read().read(),updated);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('one published chapter and a later gap fill remain visible together; stale book content is fenced',async t=>{
  const {db,book,jobs,run,read,admin,complete}=setup(t,2);
  const first=await run(2);
  const candidate=jobs.result(first.id)!.candidate;
  const revision=jobs.saveRevision(first.id,{userId:admin,publish:true,...candidate})!;
  assert.equal(jobs.getPublishedRevision(book.id)?.complete,false);
  assert.equal(complete.length,0);
  const second=await run(1);
  assert.equal(read().id,revision.id);
  assert.deepEqual(read().completedChapterIds.length,2);
  assert.equal(read().read().dialogue.length,2);
  assert.deepEqual(complete,[second.id]);
  assert.equal(jobs.getPublishedRevision(book.id)?.complete,true);
  assert.equal(jobs.getBriefSource(book.id)?.complete,true);
  db.prepare("UPDATE books SET content_hash='changed' WHERE id=?").run(book.id);
  assert.equal(jobs.getCastAnalysis(book.id),null);
  assert.equal(coverage(db,book.id).completed,0);
});

test('conflicting same-name identities do not inherit an assigned speaker',async t=>{
  const {names,genders,run,read}=setup(t,2);
  names.set(1,'青'); names.set(2,'青'); genders.set(1,'female'); genders.set(2,'male');
  await run(1);
  const first=read().read().dialogue[0]!.characterId;
  await run(2);
  const result=read().read();
  assert.equal(result.characters.length,2);
  assert.equal(result.dialogue[0]!.characterId,first);
  assert.equal(result.dialogue[1]!.characterId,null);
});

for (const action of ['adopt','discard'] as const) test('protected dialogue is not replaced until review: '+action,async t=>{
  const {db,book,jobs,run,read,names,admin,calls}=setup(t,2);
  const first=await run(1,2);
  const original=jobs.result(first.id)!.candidate;
  const previous=jobs.saveRevision(first.id,{userId:admin,publish:true,...original})!;
  names.set(2,'新人物');
  const b=getBookContentIdentity(db,book.id)!;
  const work=jobs.startTarget(book.id,admin,{analysis_base:`${b.content_version}:${b.content_hash}`,
    mode:'rebuild',request_id:randomUUID(),ranges:[{start:2,end:2}]});
  for(let i=0;i<200 && !jobs.get(work.id)!.review;i++) await wait(5);
  const pending=jobs.get(work.id)!;
  assert.equal(pending.error,'revision_conflict');
  assert.equal(pending.completedChapters,0);
  assert.equal(read().read().characters.some(role=>role.name==='新人物'),false);
  assert.ok(pending.review);
  assert.throws(()=>jobs.action(work.id,'retry'),{code:'revision_conflict'});
  assert.throws(()=>jobs.resolveReview(work.id,admin,action,pending.review!.resultId+1,previous.id),{code:'revision_conflict'});
  const confirmed=jobs.resolveReview(work.id,admin,action,pending.review!.resultId,previous.id);
  assert.equal(confirmed.status,action==='adopt'?'ready':'canceled');
  assert.equal(confirmed.completedChapters,Number(action==='adopt'));
  assert.equal(read().read().characters.some(role=>role.name==='新人物'),action==='adopt');
  assert.equal(read().read().dialogue.length,2);
  assert.equal(calls.length,3);
  assert.equal(jobs.revision(first.id,previous.id)!.dialogue.length,2);
  assert.equal(coverage(db,book.id).completed,2);
});
