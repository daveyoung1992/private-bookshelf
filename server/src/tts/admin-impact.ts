import type { DatabaseSync } from 'node:sqlite';
import type { AiJobs } from '../analysis/ai-jobs.ts';
import { parseTtsAccountEnabled, parseTtsVoiceVisibility, ttsGroupRoutingMembers, TtsSettingsError,
  type ManagedTtsSettings, type TtsGroupDto } from './managed-settings.ts';

const DETAIL_LIMIT = 50;

type Effect = 'unavailable' | 'already_unavailable' | 'routing_changed' | 'routing_unchanged';
type TargetImpact = { label: string; effect: Effect };
type GroupImpact = TargetImpact & {
  id: string;
  candidates_before: number;
  candidates_after: number;
  reader_visible_before: boolean;
  reader_visible_after: boolean;
};
type BindingRow = {
  book_id: string;
  book_title: string;
  state: 'published' | 'draft';
  voice_id: string;
  character_id: string | null;
  analysis_revision_id: string | null;
};
type BindingImpact = Omit<BindingRow, 'analysis_revision_id'> & {
  target_label: string;
  effect: Effect;
  character_name: string | null;
};

export type AdminTtsImpact = {
  reader_targets_hidden: number;
  groups: GroupImpact[];
  group_count: number;
  bindings: BindingImpact[];
  book_count: number;
  binding_counts: Record<BindingRow['state'], number>;
};

type Context = { db: DatabaseSync; ttsSettings: ManagedTtsSettings; aiJobs: Pick<AiJobs, 'getCastAnalysis'> };
const GROUP_FIELDS = ['enabled', 'listed', 'routing', 'members', 'manual_voice_id', 'same_voice'];

function readOperation(body: unknown) {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const { kind, id, ...patch } = body as Record<string, unknown>;
    if (typeof id === 'string' && id.length > 0 && id.length <= 200) {
      if (kind === 'account' || kind === 'voice') return { kind, id, patch };
      if (kind === 'group') {
        const keys = Object.keys(patch);
        if (keys.length === 1 && patch.delete === true) return { kind, id, patch: null };
        if (keys.length > 0 && keys.every((key) => GROUP_FIELDS.includes(key))) return { kind, id, patch };
      }
    }
  }
  throw new TtsSettingsError(400, 'invalid TTS impact operation');
}

function availableMembers(group: TtsGroupDto | null, enabled: (id: string) => boolean) {
  return group?.enabled ? ttsGroupRoutingMembers(group).filter(({ voice_id }) => enabled(voice_id)) : [];
}

function readerVisible(group: TtsGroupDto | null) {
  return group?.enabled === true && group.listed;
}

function compareGroup(before: TtsGroupDto, after: TtsGroupDto | null, enabled: (id: string) => boolean,
  enabledAfter: (id: string) => boolean): GroupImpact | null {
  const previous = availableMembers(before, enabled);
  const next = availableMembers(after, enabledAfter);
  const visibleBefore = readerVisible(before);
  const visibleAfter = readerVisible(after);
  const candidatesChanged = previous.length !== next.length || previous.some((member, index) =>
    member.voice_id !== next[index].voice_id || (after?.routing === 'weight' && member.weight !== next[index].weight));
  const routingChanged = candidatesChanged || (previous.length > 0 &&
    (before.routing !== after?.routing || before.same_voice !== after?.same_voice));
  const disabling = before.enabled && !after?.enabled;
  if (after && !disabling && !routingChanged && visibleBefore === visibleAfter) return null;
  const effect = next.length === 0 && (!after || disabling || routingChanged)
    ? previous.length > 0 ? 'unavailable' : 'already_unavailable'
    : routingChanged ? 'routing_changed' : 'routing_unchanged';
  return { id: before.id, label: before.label, effect, candidates_before: previous.length, candidates_after: next.length,
    reader_visible_before: visibleBefore, reader_visible_after: visibleAfter };
}

function readBindings({ db, aiJobs }: Context, targets: ReadonlyMap<string, TargetImpact>) {
  const bindings: BindingImpact[] = [];
  const bookIds = new Set<string>();
  const binding_counts = { draft: 0, published: 0 };
  if (targets.size === 0 || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'book_cast_revisions'").get()) {
    return { bindings, book_count: 0, binding_counts };
  }

  const rows = db.prepare(`WITH targets AS (SELECT value AS id FROM json_each(?)), affected AS (
    SELECT r.book_id, r.state, r.content_version, r.content_hash, r.analysis_revision_id, r.narration_voice_id AS voice_id, NULL AS character_id
    FROM book_cast_revisions r JOIN targets t ON t.id = r.narration_voice_id
    UNION ALL
    SELECT r.book_id, r.state, r.content_version, r.content_hash, r.analysis_revision_id, a.value ->> 'voice_id', a.value ->> 'character_id'
    FROM book_cast_revisions r JOIN json_each(r.assignments_json) a
    JOIN targets t ON t.id = (a.value ->> 'voice_id')
  )
  SELECT a.book_id, a.state, a.voice_id, a.character_id, b.title AS book_title,
    CASE WHEN a.content_version = b.content_version AND a.content_hash = b.content_hash THEN a.analysis_revision_id END AS analysis_revision_id
  FROM affected a JOIN books b ON b.id = a.book_id
  ORDER BY CASE a.state WHEN 'published' THEN 0 ELSE 1 END, b.title, b.id, a.character_id, a.voice_id`)
    .iterate(JSON.stringify([...targets.keys()])) as Iterable<BindingRow>;

  const analyses = new Map<string, { id: string; names: () => Map<string, string> } | null>();
  for (const { analysis_revision_id, ...row } of rows) {
    bookIds.add(row.book_id);
    binding_counts[row.state]++;
    if (bindings.length >= DETAIL_LIMIT) continue;
    let character_name: string | null = null;
    if (row.character_id !== null && analysis_revision_id !== null) {
      if (!analyses.has(row.book_id)) {
        const analysis = aiJobs.getCastAnalysis(row.book_id);
        let names: Map<string, string> | undefined;
        analyses.set(row.book_id, analysis ? {
          id: analysis.id,
          names: () => names ??= new Map(analysis.read().characters.map(({ id, name }) => [id, name])),
        } : null);
      }
      const analysis = analyses.get(row.book_id);
      if (analysis?.id === analysis_revision_id) character_name = analysis.names().get(row.character_id) ?? null;
    }
    const { label, effect } = targets.get(row.voice_id)!;
    bindings.push({ ...row, target_label: label, effect, character_name });
  }
  return { bindings, book_count: bookIds.size, binding_counts };
}

function preview(context: Context, { kind, id, patch }: ReturnType<typeof readOperation>): AdminTtsImpact {
  const { ttsSettings } = context;
  const accounts = ttsSettings.accounts();
  const voices = new Map(accounts.flatMap(({ voices }) => voices.map((voice) => [voice.id, voice] as const)));
  const enabled = (voiceId: string) => voices.get(voiceId)?.enabled === true;
  const groups = ttsSettings.listGroups();
  const targets = new Map<string, TargetImpact>();
  let groupImpacts: GroupImpact[] = [];
  let reader_targets_hidden = 0;

  if (kind === 'group') {
    const group = groups.find((item) => item.id === id);
    if (!group) throw new TtsSettingsError(404, 'TTS voice group not found');
    const after = patch === null ? null : ttsSettings.previewGroupUpdate(id, patch);
    const impact = compareGroup(group, after, enabled, enabled);
    if (impact) groupImpacts = [impact];
  } else {
    const excluded = new Set<string>();
    if (kind === 'account') {
      const account = accounts.find((item) => item.id === id);
      if (!account) throw new TtsSettingsError(404, 'TTS account not found');
      const enabledAfter = parseTtsAccountEnabled(patch);
      if (account.enabled && !enabledAfter) {
        for (const voice of account.voices) excluded.add(voice.id);
      }
    } else {
      const voice = voices.get(id);
      if (!voice) throw new TtsSettingsError(404, 'TTS voice not found');
      const visibility = parseTtsVoiceVisibility(patch);
      if (visibility === 'off' && voice.visibility !== 'off') excluded.add(id);
      if (visibility === 'group' && voice.visibility === 'public') {
        const effect = voice.enabled ? 'unavailable' : 'already_unavailable';
        targets.set(id, { label: voice.label, effect });
        reader_targets_hidden += Number(voice.enabled);
      }
    }
    if (excluded.size > 0) {
      for (const voiceId of excluded) {
        const voice = voices.get(voiceId)!;
        const wasPublic = voice.enabled && voice.visibility === 'public';
        targets.set(voiceId, { label: voice.label, effect: wasPublic ? 'unavailable' : 'already_unavailable' });
        reader_targets_hidden += Number(wasPublic);
      }
      const enabledAfter = (voiceId: string) => enabled(voiceId) && !excluded.has(voiceId);
      groupImpacts = groups.flatMap((group) => compareGroup(group, group, enabled, enabledAfter) ?? []);
    }
  }

  for (const group of groupImpacts) {
    targets.set(group.id, group);
    reader_targets_hidden += Number(group.reader_visible_before && !group.reader_visible_after);
  }
  return { ...readBindings(context, targets), reader_targets_hidden, groups: groupImpacts.slice(0, DETAIL_LIMIT),
    group_count: groupImpacts.length };
}

/** Call after administrator authentication. The preview reads one SQLite snapshot. */
export function previewAdminTtsImpact(context: Context, body: unknown): AdminTtsImpact {
  const input = readOperation(body);
  const { db } = context;
  if (db.isTransaction) return preview(context, input);
  db.exec('BEGIN');
  try {
    const impact = preview(context, input);
    db.exec('COMMIT');
    return impact;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
