export class UsageFetchError extends Error {
  readonly code: 'auth' | 'rate_limit' | 'unavailable' | 'invalid_response';

  constructor(code: UsageFetchError['code']) {
    super(code);
    this.code = code;
  }
}

const MAX_JSON_BYTES = 512 * 1024;

/** Bound the response, including the body, and never follow redirects with credentials. */
export async function readUsageJson(url: string, options: RequestInit = {}, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(12_000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  active.throwIfAborted();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(url, { ...options, redirect: 'error', signal: active });
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403) throw new UsageFetchError('auth');
      if (response.status === 429) throw new UsageFetchError('rate_limit');
      throw new UsageFetchError('unavailable');
    }
    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_JSON_BYTES) throw new UsageFetchError('invalid_response');
      try { text += decoder.decode(value, { stream: true }); }
      catch { throw new UsageFetchError('invalid_response'); }
    }
    try { return JSON.parse(text + decoder.decode()); }
    catch { throw new UsageFetchError('invalid_response'); }
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    if (error instanceof UsageFetchError) throw error;
    throw new UsageFetchError('unavailable');
  } finally {
    void reader?.cancel().catch(() => undefined);
  }
}
