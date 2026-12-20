import { sourceKey } from './official-voices.ts';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AiCharacter } from './ai-jobs.ts';
import type { TtsCandidate } from '../tts/managed-settings.ts';
import type { ManagedRoutingVoice } from '../tts/managed-router.ts';
import { VoiceTagCatalog, type VoiceTag } from './voice-tag-catalog.ts';

export type TagTarget = { kind: 'account' | 'voice' | 'group' | 'character'; id: string;
  book_id?: string; analysis_revision_id?: string };
type Changes = { added: string[]; removed: string[] };
export type Profile = { effective: Set<string>; inherited: Set<string>; key: string } & Changes;
export type VoiceProfile = { tags: Set<string>; common: Set<string> };
export const ages = ['child', 'teen', 'young', 'middle', 'senior'];
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const genderTags = (gender?: string | null) => gender === 'male' || gender === 'female' ? [gender] : [];
export const genderOf = (tags: Set<string>) => tags.has('male') === tags.has('female') ? 'unknown' : tags.has('male') ? 'male' : 'female';

export class VoiceTags {
  readonly catalog: VoiceTagCatalog;
  readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    this.catalog = new VoiceTagCatalog(db);
    db.exec(`CREATE TABLE IF NOT EXISTS voice_tag_bindings (
      target_key TEXT PRIMARY KEY, book_id TEXT REFERENCES books(id) ON DELETE CASCADE,
      added TEXT NOT NULL, removed TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS official_voice_tags (source_key TEXT PRIMARY KEY, tags_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS automatic_cast_requirements (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      publication_id TEXT NOT NULL, character_id TEXT NOT NULL, target_id TEXT NOT NULL,
      tags_json TEXT NOT NULL, language TEXT NOT NULL, free_only INTEGER NOT NULL,
      PRIMARY KEY(publication_id,character_id)
    )`);
  }
  // Snapshot the accepted role requirements. Later edits affect recommendations, not old publications.
  capture(bookId: string, publicationId: string, version: number, language: string, roles: AiCharacter[],
    bindings: { character_id: string; voice_id: string | null }[], free: Set<string>) {
    const profiles = this.profiles();
    const assignments = new Map(bindings.map(a => [a.character_id, a.voice_id]));
    const insert = this.db.prepare('INSERT INTO automatic_cast_requirements VALUES(?,?,?,?,?,?,?)');
    for (const role of roles) {
      const voiceId = assignments.get(role.id);
      if (!voiceId) continue;
      const ids = [...profiles.character(bookId, version, role).effective].filter(id => profiles.byId.get(id)?.required);
      insert.run(bookId, publicationId, role.id, voiceId, JSON.stringify(ids), language.toLowerCase().split(/[-_]/)[0]!, Number(free.has(voiceId)));
    }
  }
  memberFilter(publicationId: string, characterId: string, targetId: string) {
    const row = this.db.prepare(`SELECT tags_json, language, free_only FROM automatic_cast_requirements
      WHERE publication_id=? AND character_id=? AND target_id=?`).get(publicationId,characterId,targetId);
    if (!row) return;
    const ids = JSON.parse(String(row.tags_json)) as string[];
    const profiles = this.profiles();
    return (voice: ManagedRoutingVoice, free: boolean) => {
      if ((row.free_only && !free) || voice.language.toLowerCase().split(/[-_]/)[0] !== row.language) return false;
      const tags = profiles.voice(voice).effective;
      return ids.every(id => tags.has(id));
    };
  }
  profiles() { return new TagProfiles(this.db, this.catalog.list()); }
  save(profile: Profile, changes: Changes, bookId?: string) {
    this.db.prepare(`INSERT INTO voice_tag_bindings(target_key,book_id,added,removed) VALUES(?,?,?,?)
      ON CONFLICT(target_key) DO UPDATE SET added=excluded.added,removed=excluded.removed`)
      .run(profile.key, bookId ?? null, JSON.stringify(changes.added), JSON.stringify(changes.removed));
  }
}

// One snapshot per matching run. Never ask an AI to process book text or supplier names here.
export class TagProfiles {
  readonly tags: VoiceTag[];
  readonly byId: Map<string, VoiceTag>;
  readonly byName = new Map<string, string>();
  readonly #db: DatabaseSync;
  readonly #changes = new Map<string, Changes>();
  constructor(db: DatabaseSync, tags: VoiceTag[]) {
    this.#db = db;
    this.tags = tags;
    this.byId = new Map(tags.map(tag => [tag.id, tag]));
    for (const tag of tags) for (const name of [tag.name, ...tag.aliases]) this.byName.set(this.normalize(name), tag.id);
  }
  private normalize(name: string) { return name.normalize('NFKC').trim().replace(/\s+/gu, '').toLowerCase(); }
  private profile(key: string, inherited: Set<string>): Profile {
    let changes = this.#changes.get(key);
    if (!changes) {
      const row = this.#db.prepare('SELECT added,removed FROM voice_tag_bindings WHERE target_key=?').get(key);
      changes = row ? { added: JSON.parse(String(row.added)), removed: JSON.parse(String(row.removed)) } : { added: [], removed: [] };
      this.#changes.set(key, changes);
    }
    const effective = new Set(inherited);
    for (const id of changes.removed) effective.delete(id);
    for (const id of changes.added) {
      const category = this.byId.get(id)?.category;
      if (category === '年龄' || category === '性别') {
        for (const old of effective) if (this.byId.get(old)?.category === category) effective.delete(old);
      }
      effective.add(id);
    }
    return { ...changes, effective, inherited, key };
  }
  account(id: string) { return this.profile('account:' + id, new Set()); }
  voice(voice: Pick<ManagedRoutingVoice,'id'|'gender'|'accountId'> & Partial<Pick<ManagedRoutingVoice,'provider'|'providerVoiceId'>>) {
    const official = new Set<string>();
    const gender = genderTags(voice.gender);
    if (voice.provider && voice.providerVoiceId) {
      const key = sourceKey({provider:voice.provider,providerVoiceId:voice.providerVoiceId});
      const row = this.#db.prepare('SELECT tags_json FROM official_voice_tags WHERE source_key=?').get(key);
      if (row) for (const id of JSON.parse(String(row.tags_json)) as string[]) {
        if (this.byId.has(id) && !(gender.length && this.byId.get(id)?.category === '性别')) official.add(id);
      }
    }
    const profile = this.profile('voice:' + voice.id, new Set([...this.account(voice.accountId).effective, ...official, ...gender]));
    return {...profile, official: [...official]};
  }
  group(id: string, members: Set<string>[]) {
    const counts = new Map<string, number>();
    for (const tags of members) for (const tag of tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    const common = new Set<string>();
    const inherited = new Set<string>();
    for (const [tag, count] of counts) {
      if (count === members.length) common.add(tag);
      if (count === members.length || (!this.byId.get(tag)?.required && count * 3 >= members.length * 2)) inherited.add(tag);
    }
    return { ...this.profile('group:' + id, inherited), common };
  }
  candidate(id: string, group: boolean, members: TtsCandidate[]): VoiceProfile {
    const profiles = members.map(m => this.voice({ ...m.voice, accountId: m.account.id }).effective);
    if (!group) return { tags: profiles[0]!, common: profiles[0]! };
    const aggregate = this.group(id, profiles);
    return { tags: aggregate.effective, common: aggregate.common };
  }
  character(bookId: string, version: number, role: AiCharacter) {
    const tags = new Set(genderTags(role.gender));
    const age = String(role.age ?? '').trim();
    const numeric = /^(\d{1,3})(?:岁| years? old)?$/iu.exec(age);
    const ageId = numeric ? ages[[12,18,40,60,Infinity].findIndex(limit => Number(numeric[1]) < limit)] : this.byName.get(this.normalize(age));
    if (ageId && this.byId.get(ageId)?.category === '年龄') tags.add(ageId);
    for (const trait of role.personality) {
      const id = this.byName.get(this.normalize(trait));
      if (id && !['性别','年龄'].includes(this.byId.get(id)!.category)) tags.add(id);
    }
    return this.profile('character:' + hash([bookId,version,role.id]), tags);
  }
  dto(target: TagTarget, p: Profile) {
    const { added, removed } = p;
    const inherited = [...p.inherited].sort();
    const effective = [...p.effective].sort();
    const revision = hash([target.kind, target.id, target.book_id, target.analysis_revision_id, p.key, added, removed, inherited, effective,
      this.tags.filter(t => effective.includes(t.id)).map(t => [t.id, t.required])]);
    return { tags: this.tags, effective, inherited, added, removed, revision, ...('official' in p && {official:p.official}) };
  }
}
