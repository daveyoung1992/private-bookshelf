import type { AiJobSettings, AiSelection } from './ai-jobs.ts';
import type { AiConnection } from './ai-provider.ts';

export type ModelEntry = { account_id: string; model_id: string; enabled: boolean };
export type Cooldown = { until: number; reason: string; accountWide: boolean };
export type RequestModel = { model: AiConnection; selection: AiSelection; cooldown?: Cooldown };
// Failed attempts for one unfinished segment, oldest first. The caller resets this on success.
export type ModelHistory = readonly (Pick<AiSelection, 'accountId' | 'modelId'> & { configId?: string })[];

// Shared by the analysis and reading workers of one application. Never retain credentials.
const cooldowns = new WeakMap<AiJobSettings, Map<string, Cooldown>>();
const key = (s: AiSelection, accountWide: boolean) => JSON.stringify(accountWide ? [s.accountId] : [s.accountId, s.configId, s.modelId]);

export function coolModel(settings: AiJobSettings, target: AiSelection, cooldown: Cooldown): void {
  let entries = cooldowns.get(settings);
  if (!entries) cooldowns.set(settings, entries = new Map());
  for (const [id, item] of entries) if (item.until <= Date.now()) entries.delete(id);
  const id = key(target, cooldown.accountWide);
  if ((entries.get(id)?.until ?? 0) < cooldown.until) entries.set(id, cooldown);
}

function entries(settings: AiJobSettings): ModelEntry[] {
  if (settings.getModels) return settings.getModels();
  const selected = settings.getDefault();
  return selected ? [{ ...selected, enabled: true }] : [];
}

function resolve(settings: AiJobSettings, entry: ModelEntry): RequestModel | null {
  if (!entry.enabled) return null;
  const { account_id: accountId, model_id: modelId } = entry;
  const connection = settings.resolveModel(accountId, modelId);
  if (!connection?.structured) return null;
  const selection = { accountId, modelId, configId: connection.connectionKey };
  const map = cooldowns.get(settings);
  let cooldown: Cooldown | undefined;
  if (map) for (const id of [key(selection, true), key(selection, false)]) {
    const item = map.get(id);
    if (!item) continue;
    if (item.until <= Date.now()) map.delete(id);
    else if (!cooldown || item.until > cooldown.until) cooldown = item;
  }
  return { selection, cooldown, model: { baseUrl: connection.baseUrl, apiKey: connection.apiKey, modelId: connection.modelId, accountId,
    ...(connection.lowEffort && { lowEffort: true }) } };
}

/** Prefer untried models, then the least recently tried. Only wait if all are cooling. */
export function nextModel(settings: AiJobSettings, history: ModelHistory = []): RequestModel | null {
  let earliest: RequestModel | null = null;
  let fallback: RequestModel | null = null;
  let oldest = history.length;
  for (const entry of entries(settings)) {
    const candidate = resolve(settings, entry);
    if (!candidate) continue;
    if (candidate.cooldown) {
      if (!earliest || candidate.cooldown.until < earliest.cooldown!.until) earliest = candidate;
      continue;
    }
    const { accountId, modelId, configId } = candidate.selection;
    const last = history.findLastIndex((attempt) => attempt.accountId === accountId && attempt.modelId === modelId
      && (attempt.configId === undefined || attempt.configId === configId));
    if (last < 0) return candidate;
    if (last < oldest) {
      oldest = last;
      fallback = candidate;
    }
  }
  return fallback ?? earliest;
}

export function analysisModelStatus(settings: AiJobSettings) {
  let selected = false;
  return entries(settings).map(({ account_id, model_id, enabled }) => {
    const model = resolve(settings, { account_id, model_id, enabled });
    const active = !selected && !!model && !model.cooldown;
    if (active) selected = true;
    return { account_id, model_id, enabled, active,
      cooldown_until: model?.cooldown ? new Date(model.cooldown.until).toISOString() : null,
      reason: model?.cooldown?.reason ?? (enabled && !model ? 'model_unavailable' : null) };
  });
}
