import type { AiJobSettings, AiSelection } from './ai-jobs.ts';
import type { AiConnection } from './ai-provider.ts';

export type ModelEntry = { account_id: string; model_id: string; enabled: boolean };
export type Cooldown = { until: number; reason: string; accountWide: boolean };
export type RequestModel = { model: AiConnection; selection: AiSelection; cooldown?: Cooldown };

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
  return { selection, cooldown, model: { baseUrl: connection.baseUrl, apiKey: connection.apiKey, modelId: connection.modelId, accountId } };
}

/**
 * If all candidates are cooling, bind the scheduler's wait to the earliest recovery.
 * With a bookId, only accounts granted that book are candidates: an external
 * account without a per-book grant must never receive the book's text, while
 * local accounts need no grant (see AiSettings.checkBookAccess).
 */
export function nextModel(settings: AiJobSettings, bookId?: string): RequestModel | null {
  let earliest: RequestModel | null = null;
  for (const entry of entries(settings)) {
    if (bookId !== undefined && !settings.checkBookAccess(bookId, entry.account_id)) continue;
    const candidate = resolve(settings, entry);
    if (!candidate) continue;
    if (!candidate.cooldown) return candidate;
    if (!earliest || candidate.cooldown.until < earliest.cooldown!.until) earliest = candidate;
  }
  return earliest;
}

/** True when usable models exist but none of their accounts is granted this book. */
export function bookModelDenied(settings: AiJobSettings, bookId: string): boolean {
  let usable = false;
  for (const entry of entries(settings)) {
    if (!resolve(settings, entry)) continue;
    if (settings.checkBookAccess(bookId, entry.account_id)) return false;
    usable = true;
  }
  return usable;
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
