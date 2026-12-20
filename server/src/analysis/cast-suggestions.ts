import type { BookCastAdminDto, BookCastDraftInput } from '../tts/book-cast.ts';
import { DEFAULT_FORMAT } from '../tts/formats.ts';
import { ttsModelBilling, type ManagedTtsSettings } from '../tts/managed-settings.ts';
import { ages, genderOf, type TagProfiles, type VoiceProfile } from './voice-tags.ts';
import type { AiDialogue } from './ai-jobs.ts';

// These keys never leave the server. The same provider voice can be sold through several accounts.
export type CastCandidate = {
  id: string;
  gender: string;
  sources: Set<string>;
  free: boolean;
  group: boolean;
  profile?: VoiceProfile;
};
export type MatchResult = {
  suggested?: Required<BookCastDraftInput>;
  match_notes: { character_id: string; reasons: string[] }[];
};
const languageOf = (value: string) => value.toLowerCase().split(/[-_]/)[0];
export function castCandidates(data: BookCastAdminDto, language: string,
  settings: Pick<ManagedTtsSettings, 'resolveTarget' | 'canSendBook'>, profiles?: TagProfiles): CastCandidate[] {
  const result: CastCandidate[] = [];
  for (const option of data.voice_options) {
    if (languageOf(option.language) !== languageOf(language)) continue;
    const members = settings.resolveTarget(option.id, { admin: true, format: DEFAULT_FORMAT })?.candidates;
    if (!members?.length) continue;
    const sources = new Set<string>();
    let free = true;
    const eligible = members.every(({ account, voice, connection }) => {
      const billing = ttsModelBilling(voice.provider, 'model' in connection ? connection.model : undefined);
      if (!account.allowStorage || !settings.canSendBook(data.book_id, account.id) || (account.free && billing === 'paid') ||
          languageOf(voice.language) !== languageOf(language)) return false;
      free &&= account.local || account.free || billing === 'free';
      sources.add(JSON.stringify([voice.provider, voice.providerVoiceId]));
      return true;
    });
    if (eligible) {
      const gender = members.every(m => m.voice.gender === option.gender) ? option.gender : 'unknown';
      const group = option.kind === 'group';
      const profile = profiles?.candidate(option.id, group, members);
      const effectiveGender = profile ? genderOf(profile.tags) : gender ?? 'unknown';
      result.push({ id: option.id, gender: profile && genderOf(profile.common) !== effectiveGender ? 'unknown' : effectiveGender,
        sources, free, group, profile });
    }
  }
  return result;
}

const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
// The free preference dominates even a narrator + chapter + whole-book collision.
// Never introduce paid usage just to avoid repeating a voice.
const preferred = (v: CastCandidate) => Number(v.free) * 600 + Number(v.group && v.sources.size > 1) * 10;
const known = (gender: string | null) => gender === 'male' || gender === 'female';

function traitScore(tags: Set<string>, voice: CastCandidate, profiles?: TagProfiles) {
  const reasons: string[] = [];
  let points = 0;
  if (profiles && voice.profile) {
    const traits = voice.profile.tags;
    const age = ages.findIndex(id => tags.has(id));
    const actual = ages.findIndex(id => traits.has(id));
    if (age >= 0 && actual >= 0) {
      const gap = Math.abs(age - actual);
      points += gap === 0 ? 30 : gap === 1 ? 12 : -25;
      reasons.push(gap === 0 ? '年龄匹配' : gap === 1 ? '年龄相近' : '年龄差距较大');
    }
    const perCategory = new Map<string, number>();
    for (const id of tags) {
      const tag = profiles.byId.get(id);
      if (!tag || !traits.has(id) || tag.category === '年龄' || tag.category === '性别') continue;
      const count = perCategory.get(tag.category) ?? 0;
      if (count >= 2) continue;
      perCategory.set(tag.category, count + 1);
      points += tag.category === '音质' ? 12 : 9;
      reasons.push(tag.required ? '必选匹配 · ' + tag.name : '符合 · ' + tag.name);
    }
  }
  return { points: Math.min(70, points), reasons };
}

/** Pure preview. Preserve explicit nulls and leave missing assignments absent for future matching. */
export function matchCast(data: BookCastAdminDto, candidates: CastCandidate[], chapters: Iterable<readonly AiDialogue[]>, profiles?: TagProfiles): MatchResult {
  const { characters, content_version, analysis_revision_id } = data;
  const match_notes: MatchResult['match_notes'] = [];
  if (!analysis_revision_id) return { match_notes };
  const voices = [...candidates].sort(byId);
  const options = new Map(voices.map(v => [v.id, v]));
  const baseline = [data.published, data.draft].find(r => r?.stale_reason === null);
  const fixed = new Map<string, string | null>();
  for (const revision of [data.draft, data.published]) {
    if (revision?.stale_reason === null) {
      for (const assignment of revision.assignments) fixed.set(assignment.character_id, assignment.voice_id);
    }
  }
  const traits = new Map(characters.map(c => [c.id, profiles?.character(data.book_id, content_version, c).effective ?? new Set<string>()]));
  const gender = (c: typeof characters[number]) => profiles ? genderOf(traits.get(c.id)!) : c.gender;
  const mandatory = new Map(characters.map(c => [c.id, [...traits.get(c.id)!].filter(id => profiles?.byId.get(id)?.required)]));
  const accepts = (c: typeof characters[number], v: CastCandidate) => known(gender(c)) && v.gender === gender(c) &&
    mandatory.get(c.id)!.every(id => v.profile?.common.has(id) && v.profile.tags.has(id));
  const roles = characters.filter(c => !fixed.has(c.id));
  const chosen = new Map<string, CastCandidate>();
  const demand = new Set<string>(roles.map(gender).filter(known));
  const narratorRank = (v: CastCandidate) => preferred(v) - (demand.has(v.gender) ? 12 : 0) +
    (v.profile && [...v.profile.tags].some(id => profiles?.byId.get(id)?.name === '旁白') ? 24 : 0);
  const narrator = baseline ? options.get(baseline.narration_voice_id) :
    [...voices].sort((a,b) => narratorRank(b) - narratorRank(a) || byId(a,b))[0];
  const lines = new Map<string, number>();
  const scenes = new Map<string, Set<number>>();
  let chapter = 0;
  for (const dialogue of chapters) {
    for (const { characterId: id } of dialogue) {
      if (!id) continue;
      lines.set(id, (lines.get(id) ?? 0) + 1);
      if (!scenes.has(id)) scenes.set(id, new Set());
      scenes.get(id)!.add(chapter);
    }
    chapter++;
  }
  const uses = new Map<string, number>();
  const occupied = new Map<number, Set<string>>();
  const bind = (id: string, voice: CastCandidate) => {
    for (const source of voice.sources) {
      uses.set(source, (uses.get(source) ?? 0) + 1);
      for (const scene of scenes.get(id) ?? []) {
        if (!occupied.has(scene)) occupied.set(scene, new Set());
        occupied.get(scene)!.add(source);
      }
    }
  };
  const notes = new Map<string, string[]>();
  for (const c of characters) {
    const id = fixed.get(c.id);
    if (id === undefined) continue;
    const voice = id === null ? undefined : options.get(id);
    if (voice) bind(c.id, voice);
    notes.set(c.id, [id === null ? '保留指定旁白' : !voice || !accepts(c, voice)
      ? '保留原绑定，请核对可用性及必选标签' : '保留已有配音']);
  }
  const pools = new Map<string, CastCandidate[]>();
  const pool = (c: typeof characters[number]) => {
    const key = JSON.stringify([gender(c), ...mandatory.get(c.id)!.sort()]);
    if (!pools.has(key)) pools.set(key, voices.filter(v => accepts(c, v)));
    return pools.get(key)!;
  };
  roles.sort((a,b) => pool(a).length - pool(b).length || (lines.get(b.id) ?? 0) - (lines.get(a.id) ?? 0) || byId(a,b));
  for (const role of roles) {
    const reasons: string[] = [];
    notes.set(role.id, reasons);
    const together = new Set<string>();
    for (const scene of scenes.get(role.id) ?? []) for (const source of occupied.get(scene) ?? []) together.add(source);
    let best: { voice: CastCandidate; score: number; narration: boolean; shared: boolean; reused: boolean } | undefined;
    for (const voice of pool(role)) {
      let narration = false, shared = false, count = 0;
      for (const source of voice.sources) {
        narration ||= narrator?.sources.has(source) ?? false;
        shared ||= together.has(source);
        count = Math.max(count, uses.get(source) ?? 0);
      }
      const score = preferred(voice) + traitScore(traits.get(role.id)!, voice, profiles).points -
        Number(narration) * 220 - Number(shared) * 120 - Math.min(count, 4) * 16;
      if (!best || score > best.score) best = { voice, score, narration, shared, reused: count > 0 };
    }
    if (!best) {
      reasons.push(known(gender(role)) ? '待匹配，暂无满足全部必选标签的合规音色，暂用旁白' : '待匹配，性别未知，暂用旁白');
      continue;
    }
    chosen.set(role.id, best.voice);
    fixed.set(role.id, best.voice.id);
    bind(role.id, best.voice);
    reasons.push('性别匹配', ...traitScore(traits.get(role.id)!, best.voice, profiles).reasons);
    if (best.voice.group && best.voice.sources.size > 1) reasons.push('音色组有替补');
    if (best.voice.free) reasons.push('本地或免费');
    if (best.narration) reasons.push('可能与旁白同声');
    if (best.shared) reasons.push('可能与同章人物同声');
    else if (best.reused) reasons.push('跨角色复用');
  }
  // A bounded exchange between two unused-by-others voices cannot add a collision.
  // Never touch fixed bindings or switch billing tiers during refinement.
  const unique = roles.filter(role => {
    const v = chosen.get(role.id);
    return v && [...v.sources].every(s => !narrator?.sources.has(s) && uses.get(s) === 1);
  });
  const swapTo = (role: typeof characters[number], v: CastCandidate, reasons: string[]) => {
    chosen.set(role.id, v);
    fixed.set(role.id, v.id);
    notes.set(role.id, ['性别匹配', ...reasons, ...(v.free ? ['本地或免费'] : []),
      ...(v.group && v.sources.size > 1 ? ['音色组有替补'] : [])]);
  };
  for (let i = 0; i < unique.length; i++) {
    const a = unique[i]!;
    for (const b of unique.slice(i + 1, i + 25)) {
      const x = chosen.get(a.id)!, y = chosen.get(b.id)!;
      if (x.free !== y.free || !accepts(a, y) || !accepts(b, x)) continue;
      const left = traits.get(a.id)!, right = traits.get(b.id)!;
      const ay = traitScore(left, y, profiles), bx = traitScore(right, x, profiles);
      if (ay.points + bx.points <= traitScore(left, x, profiles).points + traitScore(right, y, profiles).points) continue;
      swapTo(a, y, ay.reasons);
      swapTo(b, x, bx.reasons);
    }
  }
  for (const c of characters) match_notes.push({ character_id: c.id, reasons: notes.get(c.id)! });
  if (!narrator) return { match_notes };
  return { match_notes, suggested: { content_version, analysis_revision_id, narration_voice_id: narrator.id,
    fallback: baseline?.fallback ?? 'sentence', assignments: characters.filter(c => fixed.has(c.id))
      .map(c => ({ character_id: c.id, voice_id: fixed.get(c.id)! })) } };
}
