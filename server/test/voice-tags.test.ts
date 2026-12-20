import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { listChapters } from '../src/db.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { ManagedTtsRouter } from '../src/tts/managed-router.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { matchCast } from '../src/analysis/cast-suggestions.ts';
import { AiJobs } from '../src/analysis/ai-jobs.ts';
import { BookCast } from '../src/tts/book-cast.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const pass = ['pass','word'].join('');
const accounts = [{id:'voicepool',provider:'qwen',local:true,allow_storage:true, label:'Local',base_url:'http://localhost:1234',
  voices: ['n','a','b','c'].map(id => ({id, label:id, provider_voice_id:'private-'+id, gender:id==='n'?'neutral':'male',language:'zh-CN'}))}];
const env = { PBS_TTS_ACCOUNTS: JSON.stringify(accounts) };

test('tag HTTP admin ACL, explicit suppression, stale writes and normalized custom names', async t => {
  const phrase = 'offline-tag-test';
  const app = await startTestServer({...env,['PBS_ADMIN_'+pass.toUpperCase()]:phrase});
  t.after(()=>app.close());
  createUser(app.db,parseUserInput({username:'reader-a',[pass]:phrase,access_scope:'all'},true));
  const admin = await app.login('admin',phrase), reader = await app.login('reader-a',phrase);
  const path = '/api/admin/tts/tags';
  const send = (suffix:string,body:unknown,method='PUT') => app.request(path+suffix,auth(admin,jsonBody(body,{method})));
  const read = async (kind:string,id:string) => {
    const r = await app.request(`${path}?kind=${kind}&id=${id}`,auth(admin));
    assert.equal(r.status,200); const data = await r.json();
    assert.doesNotMatch(JSON.stringify(data),/private-|localhost/); return data;
  };
  const update = (kind:string,id:string,revision:string,added:string[],removed:string[]=[]) => send('/bindings',{target:{kind,id},added,removed,revision});
  assert.equal((await app.request(path+'?kind=voice&id=a')).status,401);
  assert.equal((await app.request(path,auth(reader))).status,403);
  assert.equal((await app.request(path,auth(reader,jsonBody({name:'bad'})))).status,403);
  const old = await read('voice','a');
  const account = await read('account','voicepool');
  assert.equal((await update('account','voicepool',account.revision,['male'])).status,400);
  assert.equal((await update('account','voicepool',account.revision,['gentle'])).status,200);
  assert.equal((await update('voice','a',old.revision,[])).status,409);
  const inherited = await read('voice','a');
  assert.deepEqual(inherited.effective,['gentle','male']);
  assert.equal((await update('voice','a',inherited.revision,['young'],['gentle'])).status,200);
  assert.deepEqual((await read('voice','a')).effective,['male','young']);
  assert.equal((await send('',{name:'温和'},'POST')).status,200);
  const created = await (await send('',{name:'云间清音'},'POST')).json();
  assert.equal(created.required,false);
  assert.equal((await send('',{id:created.id,required:true})).status,200);
  assert.equal((await send('',{id:'male',required:false})).status,409);
  assert.equal((await update('voice','a',(await read('voice','a')).revision,['bad'])).status,400);
  assert.doesNotMatch(JSON.stringify(app.db.prepare('SELECT action,detail FROM audit_log').all()),/云间清音/);
});

test('age, observed aliases and group coverage affect ranking; mandatory tags gate actual fallback members', async t => {
  const app = await startTestServer(env);
  t.after(()=>app.close());
  const {db} = app;
  const book = createBook(db,{title:'标签验证',language:'zh-CN',chapters:[{title:'第一章',text:'小林说：等我。'}]});
  const chapterId = listChapters(db,book.id)[0].id;
  const admin = String(db.prepare("SELECT id FROM users WHERE role='admin' LIMIT 1").get()!.id);
  const ai = new AiJobs(db, { getDefault:()=>({account_id:'fixture',model_id:'model'}),
    resolveModel:()=>({baseUrl:'https://example.invalid',structured:true,modelId:'model',connectionKey:'offline'}) },
    {analyzeChapter:async()=>({characters:[],dialogue:[]})});
  t.after(()=>ai.close());
  const job = ai.start(book.id,admin);
  for(let i=0;i<200&&ai.get(job.id)?.status!=='ready';i++) await delay(10);
  ai.saveRevision(job.id,{userId:admin,publish:true,baseRevisionId:null,characters:[{id:'role',name:'小林',gender:'male',age:24,personality:['温和']}],
    dialogue:[{chapterId,characterId:'role',start:4,end:7}]});
  const settings = new ManagedTtsSettings(db,env);
  const cast = new BookCast(db,ai,settings);
  const tag = (id:string,added:string[]) => cast.tags.save(cast.tags.profiles().voice(settings.getRoutingVoice(id)!),{added,removed:[]});
  const suggestion = () => cast.suggest(book.id,cast.getAdmin(book.id));
  const selected = () => suggestion().suggested!.assignments[0]?.voice_id;
  assert.equal(selected(),'a');
  const sample = cast.getAdmin(book.id);
  const [lead] = sample.characters;
  const profiles = cast.tags.profiles();
  const observed = profiles.character(book.id, 1, lead);
  assert.deepEqual([...observed.inherited].sort(), ['gentle','male','young']);
  const actor = (id: string, gender:string, ...values:string[]) => ({
    id, gender, group:false, free:true, sources:new Set([id]),
    profile:{tags:new Set([gender,...values]), common:new Set([gender,...values])},
  });
  const exchange = matchCast({...sample, characters:[
    {...lead,id:'first',age:null,personality:['温柔']},
    {...lead,id:'second',age:null,personality:['温柔','沉稳']},
  ]},[actor('n','neutral'),actor('x','male','gentle','steady'),actor('y','male','gentle')],[],profiles);
  assert.deepEqual(exchange.suggested?.assignments.map(a=>a.voice_id),['y','x']);
  assert.match(exchange.match_notes[1].reasons.join(),/沉稳/);
  cast.tags.save(observed, {added:['senior'],removed:['gentle']},book.id);
  assert.deepEqual([...cast.tags.profiles().character(book.id,1,{...lead,age:16}).effective].sort(),['male','senior']);
  assert.equal(cast.tags.profiles().character(book.id,2,lead).effective.has('senior'),false);
  cast.tags.save(observed, {added:[],removed:[]},book.id);
  tag('a',['senior']);tag('b',['young']);tag('c',['young','gentle']);
  assert.equal(selected(),'c');
  assert.match(suggestion().match_notes[0].reasons.join(),/年龄匹配.*温柔/);
  const group = settings.createGroup({label:'男声组',gender:'male',language:'zh-CN',routing:'order',listed:false,
    members:['b','c'].map(voice_id=>({voice_id,weight:1}))});
  cast.tags.catalog.setRequired('gentle',true);
  cast.tags.save(cast.tags.profiles().group(group.id,[]),{added:['gentle'],removed:[]});
  assert.equal(selected(),'c','a manual group label cannot override missing hard requirements on its members');
  tag('b',['young','gentle']);
  assert.equal(selected(),group.id);
  const data = cast.getAdmin(book.id);
  const result = suggestion().suggested!;
  const publication = cast.saveDraft(book.id, result, {publish:true}).published!;
  cast.captureAutomatic(data,publication.id,result.assignments);
  const regenerated = cast.regenerate(book.id,{start:1,end:1}).published!;
  assert.notEqual(regenerated.id,publication.id);
  assert.ok(cast.tags.memberFilter(regenerated.id,'role',group.id));
  tag('b',['young']);
  const calls:string[]=[];
  const router = new ManagedTtsRouter(db,settings,{memberFilter:(...args)=>cast.tags.memberFilter(...args),
    synthesize:async (_,request)=>{calls.push(request.voice.id);return {provider:'qwen',audio:Buffer.from('sample'),contentType:'audio/wav'};}});
  const request = {voiceId:group.id,bookId:book.id,userId:admin,castAssigned:true,rate:1,format:DEFAULT_FORMAT,text:'等我。',
    beforeAttempt:()=>{},castTarget:{publicationId:regenerated.id,characterId:'role'}};
  await router.speak(request);
  assert.deepEqual(calls,['c']);
  tag('c',['young']);
  await assert.rejects(router.speak(request));
  assert.deepEqual(calls,['c']);
  assert.equal(selected(),group.id, 'published binding remains fixed but reports its changed eligibility');
  assert.match(suggestion().match_notes[0].reasons.join(),/核对/);
  const unbound = cast.suggest(book.id, data);
  assert.equal(unbound.suggested?.assignments.length,0);
  assert.match(unbound.match_notes[0].reasons.join(),/待匹配/);
});
