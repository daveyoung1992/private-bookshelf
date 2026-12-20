import {createHash} from 'node:crypto';
import type {TagProfiles} from './voice-tags.ts';
import type {ManagedRoutingVoice} from '../tts/managed-router.ts';
import type {TtsRouterAccount} from '../tts/managed-settings.ts';

// Qwen3-TTS CustomVoice speaker table. Only traits explicitly listed by the publisher.
// https://github.com/QwenLM/Qwen3-TTS#custom-voice-model
const qwen = new Map<string,string[]>([
  ['vivian',['bright','young','female']], ['serena',['warm','gentle','young','female']],
  ['uncle_fu',['male','low','mellow']], ['dylan',['young','male','clear','natural','dialect']],
  ['eric',['lively','male','husky','bright','dialect']], ['ryan',['energetic','male']],
  ['aiden',['cheerful','male','clear','medium']], ['ono_anna',['playful','female']], ['sohee',['warm','female']],
]);
export function sourceKey(voice: Pick<ManagedRoutingVoice,'provider'|'providerVoiceId'>) {
  return createHash('sha256').update(JSON.stringify([voice.provider,voice.providerVoiceId])).digest('hex');
}
const strings = (value:unknown) => Array.isArray(value) ? value.filter((t): t is string => typeof t === 'string' && t.length <= 64) : [];
// A supplier label may map to an existing built-in trait, never to a private custom term.
const equivalents = new Map([['character-voice','dialogue'],['advertisement','commercial'],['animated','expressive'],
  ['narrative','narrator'],['dynamic','energetic'],['upbeat','cheerful']]);
export function normalizeOfficial(labels:unknown, profiles:TagProfiles) {
  const ids=new Set<string>();
  for (const raw of strings(labels)) {
    const token=raw.normalize('NFKC').trim().replace(/\s+/gu,'').toLowerCase();
    const id=equivalents.get(token)??profiles.byName.get(token);
    if(id && profiles.byId.get(id)?.builtin) ids.add(id);
  }
  for(const category of ['性别','年龄']) {
    const group=[...ids].filter(id=>profiles.byId.get(id)?.category===category);
    if(group.length>1) for(const id of group) ids.delete(id);
  }
  return ids;
}
export async function officialLabels(account:TtsRouterAccount, voices:ManagedRoutingVoice[], get=fetch) {
  const result = new Map<string,string[]>();
  const c=account.connection;
  async function read(url:string) {
    if (c.provider==='qwen'||c.provider==='mock') throw Error('local');
    const response=await get(url,{redirect:'error',signal:AbortSignal.timeout(15000),headers:c.provider==='azure'?
      {'Ocp-Apim-Subscription-Key':c.apiKey}:{Authorization:`Bearer ${c.apiKey}`}});
    if (!response.ok) { await response.body?.cancel(); throw Error(String(response.status)); }
    return response.json();
  }
  if(c.provider==='mock') return result;
  if(c.provider==='azure') {
    const rows=await read(`https://${c.region}.tts.speech.microsoft.com/cognitiveservices/voices/list`);
    for(const v of voices){
      const row=rows.find((x:{ShortName:string})=>x.ShortName===v.providerVoiceId);
      if(row) result.set(sourceKey(v),strings([row.Gender,...strings(row.VoiceTag?.VoicePersonalities),...strings(row.VoiceTag?.Scenarios)]));
    }
  } else for(const v of voices){
    const id=v.providerVoiceId;
    if(c.provider==='qwen'){
      const tags=qwen.get(id.toLowerCase()); if(tags) result.set(sourceKey(v),tags);
      continue;
    }
    if(!/^[\w-]{1,128}$/.test(id)) continue;
    try {
      const fish=c.provider==='fish';
      const row=await read((fish?'https://api.fish.audio/model/':'https://api.speechify.ai/v1/voices/')+id);
      if(fish ? row._id===id && row.type==='tts' : row.id===id)
        result.set(sourceKey(v),fish?strings(row.tags):strings([row.gender,...strings(row.tags)]));
    } catch(error) { if(error instanceof Error && ['401','403','429'].includes(error.message)) break; }
  }
  return result;
}
