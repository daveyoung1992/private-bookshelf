// Run inside the API container. No AI, samples, or synthesis. Only aggregate counts leave the process.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { ProviderConfigStore } from '../src/provider-config-store.ts';
import { VoiceTags, genderOf } from '../src/analysis/voice-tags.ts';
import { officialLabels, sourceKey } from '../src/analysis/official-voices.ts';
import { recordAudit } from '../src/audit.ts';
import { normalizeOfficial } from '../src/analysis/official-voices.ts';

const args=process.argv.slice(2);
if(args.some(a=>!['--apply','--stdin'].includes(a)) || !process.env.PBS_DB_PATH) throw Error('Expected PBS_DB_PATH and optional --apply --stdin');
const env=process.env, db=new DatabaseSync(env.PBS_DB_PATH,{timeout:10000});
const apply=args.includes('--apply');
const settings=new ManagedTtsSettings(db,env,new ProviderConfigStore(db,env.PBS_DB_PATH));
const tags=new VoiceTags(db);
const accounts=settings.listRoutingAccounts().filter(a=>a.enabled);
const enabled=()=>settings.accounts().flatMap(a=>a.voices.map(v=>settings.getRoutingVoice(v.id)))
  .filter(v=>v?.enabled && /^zh(?:[-_]|$)/i.test(v.language));
const catalog=new Map();
if(args.includes('--stdin')){
  for(const [key,values] of JSON.parse(readFileSync(0,'utf8'))) catalog.set(key,values);
}else{
  const voices=enabled();
  for(const account of accounts){
    const batch=voices.filter(v=>v.accountId===account.id);
    if(!batch.length) continue;
    const rows=await officialLabels(account,batch);
    for(const [key,values] of rows) catalog.set(key,values);
  }
}
const summary={};
db.exec('BEGIN IMMEDIATE');
try {
  const profiles=tags.profiles();
  const upsert=db.prepare(`INSERT INTO official_voice_tags(source_key,tags_json) VALUES(?,?)
    ON CONFLICT(source_key) DO UPDATE SET tags_json=excluded.tags_json WHERE tags_json<>excluded.tags_json`);
  let changes=0;
  for(const voice of enabled()){
    const key=sourceKey(voice);
    const s=summary[voice.provider]??={voices:0,matched:0,enriched:0,age:0,genderConflict:0,male:0,female:0,unknown:0,updated:0};
    s.voices++;
    const ids=normalizeOfficial(catalog.get(key),profiles);
    if(ids.size){
      s.matched++;
      if([...ids].some(id=>profiles.byId.get(id).category!=='性别')) s.enriched++;
      if([...ids].some(id=>profiles.byId.get(id).category==='年龄')) s.age++;
      if(['male','female'].includes(voice.gender)&&genderOf(ids)!=='unknown'&&!ids.has(voice.gender)) s.genderConflict++;
      const n=Number(upsert.run(key,JSON.stringify([...ids].sort())).changes);
      s.updated+=n; changes+=n;
    }
    s[genderOf(profiles.voice(voice).effective)]++;
  }
  if(apply && changes) recordAudit(db,{action:'admin.tts.tag.initialize',outcome:'success',detail:`sources=${changes}`});
  db.exec(apply?'COMMIT':'ROLLBACK');
  console.log(JSON.stringify({apply,changes,summary}));
} finally {
  if(db.isTransaction) db.exec('ROLLBACK');
  db.close();
}
