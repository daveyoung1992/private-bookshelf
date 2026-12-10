/**
 * Bounded retry helper for the own-protocol API — NEW CODE, not upstream.
 *
 * Only safe operations retry: idempotent GETs, and only on network errors,
 * 429 or 5xx. POST /api/tts/speak is NEVER retried automatically: a retry
 * could consume provider budget twice for the same sentence. 4xx responses
 * (except 429) are surfaced immediately.
 */
export type RetryOptions = {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export function isSafeToRetry(method: string | undefined, path: string): boolean {
  const verb = (method ?? 'GET').toUpperCase();
  if (verb !== 'GET' && verb !== 'HEAD') return false;
  // Never auto-retry a synthesis request even if a caller passes one here.
  return !path.includes('/tts/speak');
}

export async function withRetry<T>(
  work: () => Promise<T>,
  options: RetryOptions & { method?: string; path: string; getStatus?: (error: unknown) => number | null } = { path: '' },
): Promise<T> {
  const { retries = 2, baseDelayMs = 200, maxDelayMs = 1600, signal, sleep = defaultSleep } = options;
  if (!isSafeToRetry(options.method, options.path)) return work();
  let attempt = 0;
  for (;;) {
    if (signal?.aborted) throw new Error('aborted');
    try {
      return await work();
    } catch (error) {
      if (attempt >= retries || signal?.aborted) throw error;
      const status = options.getStatus?.(error) ?? null;
      // Network errors have no status and are retryable; explicit 4xx are not.
      const retryable = status === null ? isNetworkError(error) : isRetryableStatus(status);
      if (!retryable) throw error;
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      attempt++;
      try {
        await sleep(delay, signal);
      } catch {
        throw error;
      }
    }
  }
}

function isNetworkError(error: unknown): boolean {
  // A TypeError from fetch means the request never reached the server.
  if (error instanceof TypeError) return true;
  return error instanceof Error && /network|fetch|aborted|timeout/i.test(error.message);
}
