import type { Book } from '../types.ts';
import type { AiCandidate } from '../analysis/ai-jobs.ts';
import { dialogueStats, type BriefApiStatus, type CharacterBrief } from '../analysis/character-briefs.ts';
import type { BookCastAssignment } from '../tts/book-cast.ts';
import type { Ctx } from './context.ts';
import { HttpError, json } from './io.ts';

/**
 * Reader-facing characters and relations. The character page is opt-in
 * (default surfaces never push it), so the full book view is given directly
 * with no progress gate: book view = whole-book important characters,
 * chapter view = this chapter's important characters derived from dialogue.
 */

export type CharacterCard = {
  id: string;
  name: string;
  aliases: string[];
  gender: string | null;
  tier: 'main' | 'supporting' | null;
  identity: string | null;
  intro: string | null;
  first_chapter: number | null;
  dialogue_count: number;
  total_dialogue_count: number;
  has_voice: boolean;
  voice_id: string | null;
};

export function buildCharactersView(input: {
  candidate: AiCandidate;
  chapterOrdinals: Map<string, number>;
  chapter: number | null;
  briefStatus: BriefApiStatus;
  analysisIncomplete: boolean;
  briefUpdatedAt: string | null;
  brief: CharacterBrief | null;
  assignments: BookCastAssignment[];
  publicVoiceIds: Set<string>;
}) {
  const { candidate, chapterOrdinals, chapter, brief } = input;
  const { counts, first } = dialogueStats(candidate, chapterOrdinals);
  const byId = new Map(candidate.characters.map((character) => [character.id, character]));
  const assignmentById = new Map(input.assignments.map((item) => [item.character_id, item.voice_id]));
  const briefById = new Map((brief?.characters ?? []).map((item) => [item.character_id, item]));

  const chapterCounts = new Map<string, number>();
  if (chapter !== null) {
    for (const line of candidate.dialogue) {
      if (!line.characterId || chapterOrdinals.get(line.chapterId) !== chapter) continue;
      chapterCounts.set(line.characterId, (chapterCounts.get(line.characterId) ?? 0) + 1);
    }
  }

  let selected: string[];
  if (chapter === null) {
    selected = brief
      ? brief.characters.map((item) => item.character_id).filter((id) => byId.has(id))
      : [...candidate.characters]
        .sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0) || a.name.localeCompare(b.name))
        .map((character) => character.id);
  } else {
    const speakers = [...chapterCounts.entries()]
      .filter(([id]) => byId.has(id))
      .sort((a, b) => b[1] - a[1] || (byId.get(a[0])!.name.localeCompare(byId.get(b[0])!.name)));
    const important = speakers.filter(([, count]) => count >= 2).slice(0, 12);
    selected = (important.length ? important : speakers.slice(0, 12)).map(([id]) => id);
    // Characters evidenced in this chapter without dialogue fill remaining slots.
    if (selected.length < 12) {
      const chosen = new Set(selected);
      for (const character of candidate.characters) {
        if (selected.length >= 12) break;
        if (chosen.has(character.id)) continue;
        if (character.evidence.some((item) => chapterOrdinals.get(item.chapterId) === chapter)) {
          selected.push(character.id);
          chosen.add(character.id);
        }
      }
    }
  }

  const tierRank = (id: string) => briefById.get(id)?.tier === 'main' ? 0
    : briefById.get(id)?.tier === 'supporting' ? 1 : 2;
  if (chapter === null && brief) {
    selected.sort((a, b) => tierRank(a) - tierRank(b)
      || (counts.get(b) ?? 0) - (counts.get(a) ?? 0));
  }

  const characters: CharacterCard[] = selected.map((id) => {
    const character = byId.get(id)!;
    const briefCharacter = briefById.get(id);
    const voiceId = assignmentById.get(id) ?? null;
    return {
      id,
      name: character.name,
      aliases: character.aliases,
      gender: character.gender && character.gender !== 'unknown' ? character.gender : null,
      tier: briefCharacter?.tier ?? null,
      identity: briefCharacter?.identity ?? null,
      intro: briefCharacter?.intro ?? null,
      first_chapter: first.get(id) ?? null,
      dialogue_count: chapter === null ? (counts.get(id) ?? 0) : (chapterCounts.get(id) ?? 0),
      total_dialogue_count: counts.get(id) ?? 0,
      has_voice: voiceId !== null,
      // Sanitize: only public catalog ids leave the server; hidden group
      // targets report has_voice with a null voice_id.
      voice_id: voiceId !== null && input.publicVoiceIds.has(voiceId) ? voiceId : null,
    };
  });

  const inView = new Set(selected);
  const relations = (brief?.relations ?? [])
    .filter((relation) => inView.has(relation.from_id) && inView.has(relation.to_id));

  const voicedIn = (ids: Iterable<string>) => [...ids]
    .filter((id) => (assignmentById.get(id) ?? null) !== null).length;
  return {
    view: chapter === null ? 'book' as const : 'chapter' as const,
    chapter,
    brief_status: input.briefStatus,
    analysis_incomplete: input.analysisIncomplete,
    brief_updated_at: input.briefUpdatedAt,
    characters,
    relations,
    cast: chapter === null
      ? { total: candidate.characters.length, voiced: voicedIn(byId.keys()) }
      : { total: characters.length, voiced: voicedIn(inView) },
  };
}

export function routeBookCharacters(ctx: Ctx, bookId: string, book: Book) {
  const rawChapter = ctx.url.searchParams.get('chapter');
  let chapter: number | null = null;
  if (rawChapter !== null) {
    if (!/^\d+$/.test(rawChapter) || Number(rawChapter) < 1) {
      throw new HttpError(400, 'invalid_chapter');
    }
    chapter = Number(rawChapter);
    const exists = ctx.db.prepare('SELECT 1 FROM chapters WHERE book_id = ? AND ordinal = ?')
      .get(bookId, chapter);
    if (!exists) throw new HttpError(404, 'chapter not found');
  }

  const analysis = ctx.aiJobs.getCastAnalysis(bookId);
  const { status, brief, analysisIncomplete, updatedAt } = ctx.characterBriefs.get(book);
  if (!analysis) {
    json(ctx.res, 200, {
      view: chapter === null ? 'book' : 'chapter', chapter, brief_status: status,
      analysis_incomplete: analysisIncomplete, brief_updated_at: updatedAt,
      characters: [], relations: [], cast: { total: 0, voiced: 0 },
    });
    return;
  }
  const chapterOrdinals = new Map(
    (ctx.db.prepare('SELECT id, ordinal FROM chapters WHERE book_id = ?').all(bookId) as
      Array<{ id: string; ordinal: number }>).map((row) => [row.id, row.ordinal]));
  json(ctx.res, 200, buildCharactersView({
    candidate: analysis.read(),
    chapterOrdinals,
    chapter,
    briefStatus: status,
    analysisIncomplete,
    briefUpdatedAt: updatedAt,
    brief,
    assignments: ctx.bookCast.readerAssignments(bookId),
    publicVoiceIds: new Set(ctx.ttsSettings.publicVoices().map((voice) => voice.id)),
  }));
}
