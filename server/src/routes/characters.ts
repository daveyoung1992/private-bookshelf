import { readerCharacterId } from '../analysis/reader-character-id.ts';
import type { AiCandidate } from '../analysis/ai-jobs.ts';
import type { BriefApiStatus, CharacterBrief } from '../analysis/character-briefs.ts';
import { withReadTransaction } from '../db.ts';
import type { BookCastAssignment } from '../tts/book-cast.ts';
import { withReaderBook } from './book-access.ts';
import type { Ctx } from './context.ts';
import { HttpError, json } from './io.ts';

const chapterLimit = 12;
const relationLimit = 40;

/** Link two distinct speakers only when both have attributed dialogue in one chapter. */
function sharedDialogue(speakers: Map<number, Set<string>>, ids: Map<string, string>) {
  const pairs = new Map<string, { from_id: string; to_id: string; label: string }>();
  for (const group of speakers.values()) {
    const visible = [...group].filter(id => ids.has(id)).map(id => ids.get(id)!).sort();
    for (const [index, from_id] of visible.entries()) {
      for (let j = index + 1; j < visible.length; j++) {
        const to_id = visible[j]!;
        pairs.set(`${from_id}:${to_id}`, { from_id, to_id, label: '同章对白' });
        if (pairs.size === relationLimit) return [...pairs.values()];
      }
    }
  }
  return [...pairs.values()];
}

export function buildCharactersView(input: {
  bookId: string;
  chapter: number | null;
  ordinals: Map<string, number>;
  candidate: AiCandidate;
  assignments: BookCastAssignment[];
  publicVoiceIds: Set<string>;
  brief?: { status: BriefApiStatus; brief: CharacterBrief | null;
    analysisIncomplete: boolean; updatedAt: string | null };
}) {
  const { bookId, chapter, candidate, ordinals, publicVoiceIds } = input;
  const voices = new Map(input.assignments.map(({ character_id, voice_id }) => [character_id, voice_id]));
  const stats = new Map(candidate.characters.map((character) => [character.id, {
    character, first: null as number | null, count: 0, total: 0, evidenced: false,
  }]));
  const speakers = new Map<number, Set<string>>();
  for (const line of candidate.dialogue) {
    const ordinal = ordinals.get(line.chapterId);
    const item = line.characterId && stats.get(line.characterId);
    if (!item || ordinal === undefined) continue;
    item.first = Math.min(ordinal, item.first ?? ordinal);
    item.total++;
    if (chapter === null || chapter === ordinal) {
      item.count++;
      const group = speakers.get(ordinal) ?? new Set<string>();
      group.add(item.character.id);
      speakers.set(ordinal, group);
    }
  }
  for (const item of stats.values()) {
    for (const evidence of item.character.evidence) {
      const ordinal = ordinals.get(evidence.chapterId);
      if (ordinal === undefined) continue;
      item.first = Math.min(ordinal, item.first ?? ordinal);
      if (chapter === ordinal) item.evidenced = true;
    }
  }

  // Keep one-line speakers ahead of evidence-only appearances, so a real pair is not lost.
  const ranked = [...stats.values()].filter(item => chapter === null || item.count > 0 || item.evidenced)
    .sort((a, b) => b.count - a.count || a.character.name.localeCompare(b.character.name, 'zh'));
  const selected = chapter === null ? ranked : ranked.slice(0, chapterLimit);

  const briefById = new Map((input.brief?.brief?.characters ?? [])
    .map((item) => [item.character_id, item]));
  const characters = selected.map(({ character, first, count, total }) => {
    const { id, name, aliases, gender } = character;
    const voice = voices.get(id) ?? null;
    const brief = briefById.get(id);
    return {
      id: readerCharacterId(bookId, id),
      name, aliases, gender: gender === 'male' || gender === 'female' || gender === 'other' ? gender : null,
      tier: brief?.tier ?? null, identity: brief?.identity ?? null, intro: brief?.intro ?? null,
      first_chapter: first,
      dialogue_count: count, total_dialogue_count: total,
      has_voice: voice !== null, voice_id: voice !== null && publicVoiceIds.has(voice) ? voice : null,
    };
  });
  const ids = new Map(selected.map((item, index) => [item.character.id, characters[index]!.id]));
  // Semantic brief relations and co-occurrence edges are never mixed: a
  // ready brief's relations (mapped to public ids, chapter view keeps the
  // subset with both ends present) replace the co-occurrence fallback.
  const semantic = (input.brief?.brief?.relations ?? []).flatMap(({ from_id, to_id, label }) => {
    const from = ids.get(from_id); const to = ids.get(to_id);
    return from && to ? [{ from_id: from, to_id: to, label }] : [];
  });
  return {
    view: chapter === null ? 'book' : 'chapter', chapter,
    brief_status: input.brief?.status ?? 'not_triggered',
    analysis_incomplete: input.brief?.analysisIncomplete ?? true,
    brief_updated_at: input.brief?.updatedAt ?? null,
    characters, relations: semantic.length ? semantic : sharedDialogue(speakers, ids),
    cast: { total: characters.length, voiced: characters.filter((item) => item.has_voice).length },
  };
}

export function routeBookCharacters(ctx: Ctx, bookId: string) {
  const result = withReaderBook(ctx, bookId, withReadTransaction, (_user, book) => {
    const values = ctx.url.searchParams.getAll('chapter');
    const chapter = values.length ? Number(values[0]) : null;
    if (chapter !== null && (values.length !== 1 || !/^\d+$/.test(values[0]!) ||
        !Number.isSafeInteger(chapter) || chapter < 1)) throw new HttpError(400, 'invalid_chapter');
    const { db } = ctx;
    if (chapter !== null && !db.prepare('SELECT 1 FROM chapters WHERE book_id = ? AND ordinal = ?')
      .get(bookId, chapter)) throw new HttpError(404, 'chapter not found');

    const analysis = ctx.aiJobs.getCastAnalysis(bookId);
    const ordinals = new Map<string, number>();
    if (analysis) {
      for (const row of db.prepare('SELECT id, ordinal FROM chapters WHERE book_id = ?').iterate(bookId)) {
        ordinals.set(String(row.id), Number(row.ordinal));
      }
    }
    const assignments = analysis ? ctx.bookCast.readerAssignments(bookId) : [];
    return buildCharactersView({
      bookId, chapter, ordinals, assignments,
      candidate: analysis?.read() ?? { characters: [], dialogue: [] },
      publicVoiceIds: new Set(assignments.length ? ctx.ttsSettings.publicVoices().map((voice) => voice.id) : []),
      brief: ctx.characterBriefs.get(book),
    });
  });
  json(ctx.res, 200, result);
}
