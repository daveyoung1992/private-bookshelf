import type { BookCast } from './book-cast.ts';
import type { ManagedTtsSettings } from './managed-settings.ts';
import { ttsGroupRoutingMembers } from './managed-settings.ts';
import type { Profile, TagProfiles, TagTarget } from '../analysis/voice-tags.ts';

export class TagBindingError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409 = 400) {
    super(status === 409 ? 'stale tag revision' : status === 404 ? 'unknown tag target' : 'invalid tag binding');
    this.status = status;
  }
}
function targetOf(input: unknown): TagTarget {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TagBindingError();
  const fields = input as Record<string,unknown>;
  const keys = fields.kind === 'character' ? ['kind','id','book_id','analysis_revision_id'] : ['kind','id'];
  if (!['account','voice','group','character'].includes(String(fields.kind)) || Object.keys(fields).length !== keys.length ||
      !keys.every(k => typeof fields[k] === 'string' && fields[k].length <= 256 && fields[k].trim())) throw new TagBindingError();
  return input as TagTarget;
}

export function tagBindings(cast: BookCast, settings: ManagedTtsSettings, input: unknown, edit?: Record<string, unknown>) {
  const target = targetOf(input);
  const { id, kind } = target;
  const lookup = (profiles: TagProfiles): Profile => {
    switch (kind) {
      case 'account': {
        if (!settings.listRoutingAccounts().some(a => a.id === id)) throw new TagBindingError(404);
        return profiles.account(id);
      }
      case 'voice': {
        const voice = settings.getRoutingVoice(id);
        if (!voice) throw new TagBindingError(404);
        return profiles.voice(voice);
      }
      case 'group': {
        const group = settings.listGroups().find(g => g.id === id);
        if (!group) throw new TagBindingError(404);
        const members = ttsGroupRoutingMembers(group).flatMap(m => {
          const voice = settings.getRoutingVoice(m.voice_id);
          return voice?.enabled ? [profiles.voice(voice).effective] : [];
        });
        return profiles.group(id, members);
      }
      case 'character': {
        const data = cast.getAdmin(target.book_id!);
        if (data.analysis_revision_id !== target.analysis_revision_id) throw new TagBindingError(409);
        const role = data.characters.find(c => c.id === id);
        if (!role) throw new TagBindingError(404);
        return profiles.character(data.book_id, data.content_version, role);
      }
    }
  };
  const profiles = cast.tags.profiles();
  const current = lookup(profiles);
  const dto = profiles.dto(target, current);
  if (!edit) return dto;
  if (!Object.keys(edit).every(k => ['target','revision','added','removed'].includes(k)) || typeof edit.revision !== 'string') throw new TagBindingError();
  if (dto.revision !== edit.revision) throw new TagBindingError(409);
  const ids = (items: unknown): string[] => {
    if (!Array.isArray(items) || items.length > 256 || new Set(items).size !== items.length ||
        items.some(i => typeof i !== 'string' || !profiles.byId.has(i))) throw new TagBindingError();
    return items.slice().sort();
  };
  const added = ids(edit.added), removed = ids(edit.removed);
  if (added.some(id => removed.includes(id))) throw new TagBindingError();
  for (const category of ['性别','年龄']) {
    const selected = added.filter(id => profiles.byId.get(id)?.category === category);
    if (selected.length > (kind === 'account' ? 0 : 1)) throw new TagBindingError();
  }
  cast.tags.save(current, { added, removed }, target.book_id);
  const next = cast.tags.profiles();
  return next.dto(target, lookup(next));
}
