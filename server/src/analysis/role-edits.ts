import type { AiCandidate, AiCharacter } from './ai-jobs.ts';
import { AiJobError } from './ai-job-runtime.ts';

export const nameKey = (name: string) => name.normalize('NFKC').toLowerCase().trim();
export type RoleEdit = { id: string; aliases?: string[]; mergeInto?: string };
export type RoleState = { reserved: number; removed: string[] };
export type RoleMerge = {
  bookId: string; previous: string; next: string; source: string; target: string;
  expectedCastRevisionId: unknown; expectedDraftRevisionId: unknown;
};

// Only this narrow subset may be applied to an unfinished analysis.
export function roleEdit(patch: unknown): RoleEdit | undefined {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
  const { characters, dialogue } = patch as Record<string, unknown>;
  if (!Array.isArray(characters) || characters.length !== 1 ||
      (dialogue !== undefined && (!Array.isArray(dialogue) || dialogue.length))) return;
  const item = characters[0];
  if (!item || typeof item !== 'object' || typeof item.id !== 'string' || item.id !== item.id.trim() ||
      Object.keys(item).length !== 2) return;
  if (Array.isArray(item.aliases)) return { id: item.id, aliases: item.aliases };
  if (typeof item.mergeInto === 'string' && item.mergeInto.trim() === item.mergeInto && item.mergeInto) {
    return { id: item.id, mergeInto: item.mergeInto };
  }
}

export function distinctAliases(names: string[]) {
  const unique = new Map<string, string>();
  for (const name of names) if (!unique.has(nameKey(name))) unique.set(nameKey(name), name);
  return [...unique.values()];
}

export function checkRoleNames(characters: AiCharacter[], edited: Set<string>) {
  const owners = new Map<string, string>();
  for (const role of characters) {
    for (const name of [role.name, ...role.aliases]) {
      const key = nameKey(name);
      const owner = owners.get(key);
      // Unrelated ambiguities in model output must not block their incremental repair.
      if ((edited.has(role.id) && (!key || key === '旁白' || !name.isWellFormed())) ||
          (owner && (edited.has(owner) || edited.has(role.id)))) throw new AiJobError('alias_conflict');
      owners.set(key, role.id);
    }
  }
}

// A removed name must not come back as a model-suggested alias on the next page.
// Reserve retired IDs too, even when the highest numbered character was merged away.
export function roleState(jobId: string, before: AiCandidate, after: AiCandidate, prior?: RoleState): RoleState {
  const removed = new Set(prior?.removed);
  let reserved = prior?.reserved ?? 0;
  for (const role of before.characters) {
    const number = Number(role.id.slice(jobId.length + 1));
    if (role.id.startsWith(`${jobId}:`) && Number.isSafeInteger(number)) reserved = Math.max(number, reserved);
    for (const name of role.aliases) removed.add(nameKey(name));
  }
  for (const role of after.characters) for (const name of [role.name, ...role.aliases]) removed.delete(nameKey(name));
  return { reserved, removed: [...removed] };
}
