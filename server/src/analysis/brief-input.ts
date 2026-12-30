import { createHash } from 'node:crypto';
import type { AiCandidate } from './ai-jobs.ts';
import type { CharacterBrief } from './character-briefs.ts';
import type { Book } from '../types.ts';

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Hash only what the model sees. Never persist the prompt or its quotations. */
export function briefInput(book: Pick<Book, 'title' | 'author' | 'summary'>, candidate: AiCandidate,
  chapterOrdinals: Map<string, number>, stats: { counts: Map<string, number>; chapters: Map<string, Set<number>>; first: Map<string, number> }) {
  const { title, author, summary } = book;
  const characters = [...candidate.characters]
    .sort((a, b) => (stats.counts.get(b.id) ?? 0) - (stats.counts.get(a.id) ?? 0) || a.id.localeCompare(b.id))
    .slice(0, 60)
    .map(character => ({
      character_id: character.id,
      name: character.name,
      aliases: [...character.aliases].sort(),
      gender: character.gender,
      personality: [...character.personality].sort(),
      dialogue_count: stats.counts.get(character.id) ?? 0,
      chapter_coverage: stats.chapters.get(character.id)?.size ?? 0,
      first_chapter: stats.first.get(character.id) ?? null,
      // Aggregation order follows result commits. Select quotes in directory order instead.
      evidence: [...character.evidence].sort((a, b) =>
        (chapterOrdinals.get(a.chapterId) ?? Infinity) - (chapterOrdinals.get(b.chapterId) ?? Infinity)
        || a.start - b.start || a.end - b.end).slice(0, 2).map(item => item.quote),
    }));
  const metadata = { title, author, summary };
  const hashes = Object.fromEntries(characters.map(item => [item.character_id, digest([metadata, item])]));
  return { metadata, characters, hashes, digest: digest(hashes) };
}

export type BriefInput = ReturnType<typeof briefInput>;
export type PreviousBrief = { hashes: Record<string, string>; brief: CharacterBrief };

/** A changed endpoint invalidates its edges. Retain both endpoints of every other relation. */
export function briefChanges(input: BriefInput, previous?: PreviousBrief) {
  const changed = new Set(input.characters.filter(item => previous?.hashes[item.character_id] !== input.hashes[item.character_id])
    .map(item => item.character_id));
  const retained = new Set(input.characters.filter(item => !changed.has(item.character_id)).map(item => item.character_id));
  const characters = input.characters.filter(item => changed.has(item.character_id));
  const user = { ...input.metadata, characters, ...(retained.size && {
    related_characters: input.characters.filter(item => retained.has(item.character_id))
      .map(({ character_id, name }) => ({ character_id, name })),
  }) };
  const merge = (output: unknown) => {
    if (!previous) return output;
    const result = output as Partial<CharacterBrief> | null;
    const updates = Array.isArray(result?.characters)
      ? result.characters.filter(item => changed.has(item?.character_id)) : [];
    if (changed.size && !updates.length) throw new Error('invalid_brief');
    const relations = Array.isArray(result?.relations)
      ? result.relations.filter(item => changed.has(item?.from_id) || changed.has(item?.to_id)) : [];
    return {
      characters: [...previous.brief.characters.filter(item => retained.has(item.character_id)), ...updates],
      relations: [...previous.brief.relations.filter(edge => retained.has(edge.from_id) && retained.has(edge.to_id)), ...relations],
    };
  };
  return { changed, user, merge };
}
