import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { AiJobs } from '../src/analysis/ai-jobs.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, listBooks } from '../src/db.ts';
import { AudioInventory } from '../src/tts/audio-inventory.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';

function setup(t: TestContext, length = 2000) {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:', PBS_DEMO_MODE: '1' }));
  const book = listBooks(db)[0]!;
  const admin = db.prepare("SELECT id FROM users WHERE role='admin'").get()!.id as string;
  db.prepare('DELETE FROM chapters WHERE book_id=?').run(book.id);
  const insert = db.prepare(`INSERT INTO chapters (id,book_id,ordinal,title,content_ref,content_hash,word_count,text)
    VALUES (?,?,?,'章','ref',?,10,?)`);
  for (let i=1; i<=length; i++) insert.run('chapter-'+i,book.id,i,'hash-'+i,`甲说：“走。”`);
  let now = Date.now();
  const audio = new AudioInventory(db,new SharedAudio(db,':memory:'),()=>now);
  const target = {book_id:book.id,cast_revision_id:'cast',content_version:book.contentVersion!,chapter_end:length,requested_by:admin};
  const calls:number[]=[];
  const make = () => new AiJobs(db,{
    getDefault:()=>({account_id:'fixture',model_id:'m'}),
    resolveModel:()=>({baseUrl:'https://fixture.invalid',connectionKey:'fixture',structured:true,modelId:'m'}),
  },{
    analysisWindow:id=>audio.analysisWindow(id),
    async analyzeChapter(input) {
      input.beforeRequest();
      calls.push(input.chapter.ordinal);
      return { characters:[{name:'甲',evidence:[{start:0,end:1,quote:'甲'}]}],
        dialogue:[{start:4,end:6,quote:'走。',character_name:'甲'}],usage:{calls:1} };
    },
  });
  let jobs=make();
  t.after(()=>{jobs.close();db.close();});
  const job=jobs.enqueueAutomatic(book.id,admin)!;
  let sequence=0;
  return {bookId:book.id,admin,db,calls,job,audio,target,get jobs(){return jobs;},
    restart(){jobs.close();jobs=make();jobs.refreshDemand(book.id);},
    play(ordinal:number){
      audio.activity({...target,ordinal,user_id:admin,session_id:'s',sequence:++sequence,state:'playing',played_ms:0,rate:1});
      jobs.refreshDemand(book.id);
    },
    idle(){now+=600_000;jobs.refreshDemand(book.id);},
    async ready(id = job.id){
      for(let n=0;n<300;n++){
        if(jobs.get(id)?.status==='ready')return;
        await wait(5);
      }
      assert.fail(JSON.stringify(jobs.get(id)));
    },
  };
}

test('fresh import stops at four, survives restart and skips a gap on explicit play',async t=>{
  const f=setup(t);
  await f.ready();
  assert.deepEqual(f.calls,[1,2,3,4]);
  const first=f.jobs.getCastAnalysis(f.bookId)!.read().characters[0]!.id;
  f.audio.register(f.target);
  f.restart();
  assert.equal(f.jobs.prepare(f.bookId,800),'unavailable');
  await wait(25);
  assert.equal(f.calls.length,4);
  assert.equal(f.jobs.prepare(f.bookId,800,f.admin),'preparing');
  f.jobs.prepare(f.bookId,800,f.admin);
  await f.ready();
  assert.deepEqual(f.calls,[1,2,3,4,800]);
  assert.equal(f.jobs.prepare(f.bookId,800),'ready');
  f.play(800);
  await f.ready();
  const window=f.audio.analysisWindow(f.bookId)!;
  assert.ok(window.active);
  assert.equal(window.analysis.at(-1),window.audio.at(-1)!+3);
  assert.deepEqual(f.calls.slice(4),window.analysis);
  const count=f.calls.length;
  f.idle();
  f.restart();
  await wait(25);
  assert.equal(f.calls.length,count);
  f.play(20);
  await f.ready();
  assert.equal(f.calls[count],20);
  assert.equal(f.jobs.getCastAnalysis(f.bookId)!.read().characters[0]!.id,first);
  assert.equal(f.jobs.list(f.bookId).length,1);
  assert.equal(f.jobs.usage('fixture','').calls,f.calls.length);
});

test('an unconfigured AI pool never registers a start that cannot run', async t => {
  const f = setup(t, 8);
  await f.ready();
  f.jobs.close();
  const disabled = new AiJobs(f.db, {
    getDefault: () => ({ account_id: 'fixture', model_id: 'disabled' }),
    resolveModel: () => null,
  }, { autoStart: false, analyzeChapter: async () => assert.fail('no active model') });
  try {
    assert.equal(disabled.prepare(f.bookId, 8, f.admin), 'unavailable');
    assert.equal(disabled.prepare(f.bookId, 1), 'ready');
    assert.equal(f.db.prepare('SELECT 1 FROM ai_analysis_starts').get(), undefined);
  } finally { disabled.close(); }
});

test('migration limits the first imported job only and preserves audited manual starts', async t => {
  const f=setup(t,12);
  await f.ready();
  f.jobs.close();
  const db=f.db;
  db.exec(`CREATE TABLE IF NOT EXISTS txt_import_receipts (book_id TEXT,owner_id TEXT);
    ALTER TABLE ai_analysis_jobs DROP COLUMN automatic;
    ALTER TABLE ai_analysis_jobs DROP COLUMN demand_priority;
    UPDATE ai_analysis_jobs SET status='queued'`);
  db.prepare('INSERT INTO txt_import_receipts(book_id,owner_id) VALUES(?,?)').run(f.bookId,f.admin);
  f.restart();
  assert.equal(f.jobs.inventory.job(f.bookId)?.automatic,1);
  await f.ready();
  assert.deepEqual(f.calls,[1,2,3,4]);
  f.jobs.close();
  db.exec(`ALTER TABLE ai_analysis_jobs DROP COLUMN automatic;
    ALTER TABLE ai_analysis_jobs DROP COLUMN demand_priority;
    UPDATE ai_analysis_jobs SET status='queued'`);
  db.prepare(`INSERT INTO audit_log(id,at,action,target,outcome) VALUES('start','test','admin.ai.job.start',?,'success')`).run(f.job.id);
  f.restart();
  assert.equal(f.jobs.inventory.job(f.bookId), undefined);
  assert.equal(db.prepare('SELECT automatic FROM ai_analysis_jobs WHERE id=?').get(f.job.id)?.automatic, 0);
  await f.ready();
  assert.equal(f.calls.length,4, 'migration cannot expand the four stored targets');
});

test('short books stop at the end and an explicit full run reuses a separate inventory job',async t=>{
  const short=setup(t,2);
  await short.ready();
  assert.deepEqual(short.calls,[1,2]);
  const f=setup(t,7);
  await f.ready();
  const full = f.jobs.start(f.bookId,f.admin);
  assert.notEqual(full.id, f.job.id);
  assert.equal(full.reusedChapters, 4);
  await f.ready(full.id);
  assert.equal(f.jobs.inventory.job(f.bookId)?.id, f.job.id);
  assert.equal(f.jobs.get(f.job.id)?.totalChapters, 4);
  assert.deepEqual(f.calls,[1,2,3,4,5,6,7]);
});
