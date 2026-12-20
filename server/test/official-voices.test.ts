import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {VoiceTags} from '../src/analysis/voice-tags.ts';
import {sourceKey,normalizeOfficial,officialLabels} from '../src/analysis/official-voices.ts';

test('official attributes follow the upstream identity and never override operator exclusions', t=>{
 const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
 db.exec('CREATE TABLE books(id TEXT PRIMARY KEY)');
 const tags=new VoiceTags(db), profiles=tags.profiles();
 const voice={id:'local',provider:'fish',providerVoiceId:'source',accountId:'account',gender:'neutral'};
 const parsed=normalizeOfficial(['Male','middle-aged','deep','narration','unknown label'],profiles);
 assert.deepEqual([...parsed],['male','middle','low','narrator']);
 assert.deepEqual([...normalizeOfficial(['female','male','child','teen','calm'],profiles)],['calm']);
 db.prepare('INSERT INTO official_voice_tags VALUES(?,?)').run(sourceKey(voice),JSON.stringify([...parsed]));
 const initial=profiles.voice(voice);
 assert.deepEqual(initial.effective,parsed);
 assert.equal(profiles.voice({...voice,providerVoiceId:'different'}).effective.size,0);
 assert.equal(profiles.voice({...voice,gender:'female'}).effective.has('male'),false);
 tags.save(initial,{added:['senior'],removed:['low']});
 assert.deepEqual([...tags.profiles().voice(voice).effective].sort(),['male','narrator','senior']);
});

test('provider metadata only, no synthesis, samples or free-text inference',async()=>{
 for(const provider of ['fish','speechify','azure','qwen']){
   const voice={providerVoiceId:'vivian',provider};
   const rows=await officialLabels({connection:{provider,region:'eastus'}},[voice],async(url,init)=>{
     assert.notEqual(provider,'qwen');assert.equal(init.redirect,'error');assert.equal(init.method,undefined);
     assert.match(String(url),/\/voices\/list|\/model\/vivian|\/voices\/vivian/);
     return Response.json(provider==='azure'?[{ShortName:'vivian',Gender:'Female',VoiceTag:{VoicePersonalities:['Bright']},StyleList:['angry']}]:
       {id:'vivian',_id:'vivian',type:'tts',gender:'Female',tags:['female'],description:'angry',samples:['private']});
   });
   const labels=rows.get(sourceKey(voice));assert.ok(labels?.includes('female')||labels?.includes('Female'));
   assert.doesNotMatch(JSON.stringify(labels),/angry|private/);
 }
});
