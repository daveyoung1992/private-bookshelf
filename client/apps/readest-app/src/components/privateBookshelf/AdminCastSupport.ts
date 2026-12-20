import { loadHostConfig } from '@/services/privateBookshelf/config';
import { loadCurrentUser, loadSession } from '@/services/privateBookshelf/session';
import {
  ApiError,
  type BookCastAdmin,
  type BookCastDraftInput,
  type BookCastRevision,
} from '@/services/privateBookshelf';

export type CastForm = {
  narration: string;
  fallback: BookCastDraftInput['fallback'];
  // undefined = unassigned, '' = explicitly use narration.
  assignments: Record<string, string | undefined>;
};

export type CastVoice = BookCastAdmin['voice_options'][number];

const castErrorReasons: Readonly<Record<string, string>> = {
  analysis_not_published: '本书暂时没有可用于配音的人物分析，请查看分析进度。',
  analysis_changed: '人物分析已变化，请刷新后核对。',
  content_changed: '正文已变化，请刷新后核对。',
  cast_not_published: '本书尚未启用分角色朗读。',
  voice_unavailable: '所选音色或音色组当前不可用，请检查供应商账号和音色设置。',
  invalid_cast: '配音内容未通过校验，请核对旁白、人物和换声设置。',
  invalid_voice: '所选音色不可直接绑定，请选择可用的独立音色或所属音色组。',
  invalid_character: '人物分析中的角色已变化，请刷新后重试。',
  narrator_required: '请先保存旁白音色，再为角色单独选择音色。',
  draft_changed: '配音已被其他管理员更新，请核对后重新确认。',
  cast_changed: '配音表已被其他管理员更新，本次未保存；当前页面的修改仍保留。',
  book_not_found: '书籍已不可用。',
};

export function castError(failure: unknown, fallback: string) {
  if (failure instanceof ApiError) {
    if (failure.code && Object.hasOwn(castErrorReasons, failure.code))
      return castErrorReasons[failure.code]!;
    if (failure.status === 401) return '登录已过期，请重新登录管理员账号。';
    if (failure.status === 403) return '当前账号没有管理权限，请切换到管理员账号。';
    if (failure.status === 404) return '书籍或人物分析已不可用，请刷新后重试。';
    if (failure.status === 409)
      return '配音或分析已变化，请刷新后重新核对。';
    if (failure.status === 429) return '当前请求受限，请稍后重试。';
    if (failure.status === 400 || failure.status === 422)
      return '提交内容未通过校验，请检查填写项。';
  }
  return fallback;
}

function genderLabel(value: string | null) {
  if (!value) return '';
  if (value === 'male') return '男';
  if (value === 'female') return '女';
  if (value === 'unknown') return '性别未知';
  return value;
}

export function characterTraits(character: BookCastAdmin['characters'][number]) {
  return [
    genderLabel(character.gender),
    character.age === null || character.age === '' ? '' : `${character.age}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

function isCurrentRevision(revision?: BookCastRevision) {
  return !!revision && revision.stale_reason === null;
}

/** The revision the binding endpoint compares against when it expects a revision ID. */
export function baseRevision(data: BookCastAdmin) {
  if (isCurrentRevision(data.published)) return data.published;
  if (isCurrentRevision(data.draft)) return data.draft;
  return undefined;
}

export function expectedRevisionId(data: BookCastAdmin) {
  return baseRevision(data)?.id ?? null;
}

/** The revision whose values are shown in the editor, even when it is stale. */
export function displayRevision(data: BookCastAdmin) {
  if (isCurrentRevision(data.published)) return data.published;
  if (isCurrentRevision(data.draft)) return data.draft;
  return data.draft ?? data.published;
}

export function isCastEnabled(data: BookCastAdmin) {
  return isCurrentRevision(data.published);
}

export function hasStaleOnlyBase(data: BookCastAdmin) {
  return !baseRevision(data) && !!(data.published || data.draft);
}

export function formOf(data: BookCastAdmin, revision: BookCastDraftInput | undefined): CastForm {
  const bindings = new Map(revision?.assignments.map(({ character_id, voice_id }) => [character_id, voice_id ?? '']));
  const assignments = Object.fromEntries(data.characters.map(({ id }) => [id, bindings.get(id)]));
  return {
    narration: revision?.narration_voice_id ?? '',
    fallback: revision?.fallback ?? 'sentence',
    assignments,
  };
}

export function assignmentValue(revision: BookCastDraftInput | undefined, characterId: string) {
  const binding = revision?.assignments.find(({ character_id }) => character_id === characterId);
  return binding ? (binding.voice_id ?? '') : undefined;
}

export function knownCharacters(data: BookCastAdmin) {
  const bindings = [...(data.published?.assignments ?? []), ...(data.draft?.assignments ?? [])];
  return new Set(bindings.map(({ character_id }) => character_id));
}

export function castSuggestion(data: BookCastAdmin) {
  const suggestion = data.suggested;
  if (
    !suggestion ||
    suggestion.content_version !== data.content_version ||
    suggestion.analysis_revision_id !== data.analysis_revision_id
  )
    return;
  const voices = new Set(data.voice_options.map(({ id }) => id));
  const characters = new Set(data.characters.map(({ id }) => id));
  const known = knownCharacters(data);
  const revision = displayRevision(data);
  const narrator =
    !revision && voices.has(suggestion.narration_voice_id)
      ? { narration: suggestion.narration_voice_id, fallback: suggestion.fallback }
      : undefined;
  const assignments = new Map<string, string>();
  for (const { character_id, voice_id } of suggestion.assignments) {
    if (
      voice_id &&
      voices.has(voice_id) &&
      characters.has(character_id) &&
      !known.has(character_id)
    ) {
      assignments.set(character_id, voice_id);
    }
  }
  return { narrator, assignments };
}

const RECENTS_KEY = 'private-bookshelf:admin-cast-voice-recents:v1';

type RecentStorage = Pick<Storage, 'getItem'> & Partial<Pick<Storage, 'setItem'>>;

function storageFor(storage?: RecentStorage): RecentStorage | null {
  if (storage) return storage;
  if (typeof window === 'undefined') return null;
  return window.localStorage;
}

export function castRecentsScope(): string | null {
  if (typeof window === 'undefined') return null;
  let host = window.location.origin;
  try {
    host = loadHostConfig()?.baseUrl ?? host;
  } catch {
    /* ignore unavailable host configuration */
  }
  let identity: string | undefined;
  try {
    identity = loadCurrentUser()?.id ?? loadSession()?.loginId;
  } catch {
    /* ignore unavailable cached session */
  }
  // Never share recent-voice history through a global fallback. An admin
  // without a cached user or session simply gets no local history.
  return identity ? `${host}|${identity}` : null;
}

function readRecentsMap(storage: Pick<Storage, 'getItem'>) {
  try {
    const raw = storage.getItem(RECENTS_KEY);
    if (!raw) return {} as Record<string, string[]>;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {} as Record<string, string[]>;
    const map: Record<string, string[]> = {};
    for (const [scope, value] of Object.entries(parsed)) {
      if (!Array.isArray(value)) continue;
      map[scope] = value.filter((id): id is string => typeof id === 'string' && !!id).slice(0, 8);
    }
    return map;
  } catch {
    return {} as Record<string, string[]>;
  }
}

export function readCastRecents(
  scope: string | null = castRecentsScope(),
  storage?: Pick<Storage, 'getItem'>,
) {
  if (!scope) return [];
  const store = storageFor(storage);
  if (!store) return [];
  return readRecentsMap(store)[scope] ?? [];
}

export function rememberCastRecents(
  voiceIds: Array<string | null | undefined>,
  scope: string | null = castRecentsScope(),
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
) {
  if (!scope) return [];
  const store = storageFor(storage);
  if (!store) return [];
  const map = readRecentsMap(store);
  const next = [
    ...new Set([...voiceIds.filter((id): id is string => !!id), ...(map[scope] ?? [])]),
  ].slice(0, 8);
  map[scope] = next;
  try {
    store.setItem?.(RECENTS_KEY, JSON.stringify(map));
  } catch {
    /* storage may be unavailable */
  }
  return next;
}
