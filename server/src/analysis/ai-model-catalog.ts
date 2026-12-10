import { readUsageJson, UsageFetchError } from '../provider-usage/transport.ts';

export type AiModelCatalogEntry = { id: string; label: string };

export class AiModelCatalogError extends Error {
  readonly code: UsageFetchError['code'];

  constructor(code: UsageFetchError['code']) {
    super(`AI model catalog: ${code}`);
    this.code = code;
  }
}

export function isAiCatalogModelId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 256 && id.trim() === id &&
    /^[A-Za-z0-9_][A-Za-z0-9._:@+-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._:@+-]*)*$/u.test(id);
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function displayName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 160 || !value.isWellFormed() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) {
    return undefined;
  }
  return value.trim() || undefined;
}

/** The connection must come from server-side account settings. */
export async function fetchAiModelCatalog(
  { baseUrl, apiKey }: { baseUrl: string; apiKey?: string },
  signal?: AbortSignal,
): Promise<AiModelCatalogEntry[]> {
  let payload: unknown;
  try {
    payload = await readUsageJson(`${baseUrl}/models`, {
      method: 'GET',
      headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    }, signal);
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    throw new AiModelCatalogError(error instanceof UsageFetchError ? error.code : 'unavailable');
  }
  const data = object(payload)?.data;
  if (!Array.isArray(data)) throw new AiModelCatalogError('invalid_response');

  const models = new Map<string, AiModelCatalogEntry>();
  for (const item of data) {
    const model = object(item);
    const id = model?.id;
    if (!isAiCatalogModelId(id) || models.has(id) || (apiKey && id.includes(apiKey))) continue;
    const name = displayName(model?.display_name) ?? displayName(model?.name);
    const label = name && !(apiKey && name.includes(apiKey)) ? name : id;
    models.set(id, { id, label });
  }
  return [...models.values()];
}
