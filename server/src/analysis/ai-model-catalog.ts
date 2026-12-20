import { readUsageJson, UsageFetchError } from '../provider-usage/transport.ts';

export type AiModelCatalogEntry = { id: string; label: string; structured?: boolean; lowEffort?: boolean };

export const AI_MODEL_CATALOG_CONCURRENCY = 8;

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

function structuredOutput(model: Record<string, unknown> | undefined): boolean | undefined {
  const capabilities = object(model?.capabilities);
  const reported = [model?.structured, model?.supports_structured_output, model?.supports_structured_outputs,
    capabilities?.structured_output, capabilities?.structured_outputs];
  if (reported.includes(false)) return false;
  if (reported.includes(true)) return true;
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
    const structured = structuredOutput(model);
    const levels = [model?.reasoning_levels, model?.supported_reasoning_levels];
    const lowEffort = model?.reasoning !== false && levels.some(list => Array.isArray(list) &&
      list.some(item => item === 'low' || object(item)?.effort === 'low'));
    models.set(id, { id, label, ...(structured === undefined ? {} : { structured }), ...(lowEffort && { lowEffort }) });
  }
  return [...models.values()];
}

/** Share the network limit across aggregate, per-account and selection requests. */
export class AiModelCatalogFetcher {
  #active = 0;
  readonly #waiting = new Set<() => void>();

  async fetch(connection: Parameters<typeof fetchAiModelCatalog>[0], signal?: AbortSignal): Promise<AiModelCatalogEntry[]> {
    signal?.throwIfAborted();
    if (this.#active < AI_MODEL_CATALOG_CONCURRENCY) {
      this.#active++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          signal?.removeEventListener('abort', cancel);
          this.#waiting.delete(start);
          resolve();
        };
        const cancel = () => {
          this.#waiting.delete(start);
          reject(signal?.reason);
        };
        this.#waiting.add(start);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    }
    try {
      return await fetchAiModelCatalog(connection, signal);
    } finally {
      const next = this.#waiting.values().next().value;
      if (next) next();
      else this.#active--;
    }
  }
}
