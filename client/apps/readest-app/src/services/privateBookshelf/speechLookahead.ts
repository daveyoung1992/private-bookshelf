type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Stop waiting even if the transport completes after cancellation. */
export function waitForSpeech<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void request.then(resolve, reject).then(() => signal.removeEventListener('abort', abort));
  });
}

/** One synthesis ahead. Failures are consumed in order, never retried here. */
export class SpeechLookahead<T> {
  private slot?: { key: string; abort: AbortController; result: Promise<Outcome<T>> };

  constructor(private readonly session: AbortSignal) {}

  start(key: string, fetch: (signal: AbortSignal) => Promise<T>): void {
    if (this.slot || this.session.aborted) return;
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, this.session]);
    const result = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return fetch(signal);
    }).then<Outcome<T>, Outcome<T>>(
      (value) => ({ ok: true, value }),
      (error: unknown) => ({ ok: false, error }),
    );
    this.slot = { key, abort, result };
  }

  take(key: string, signal: AbortSignal): Promise<T> | undefined {
    const slot = this.slot;
    if (!slot) return;
    if (slot.key !== key) {
      this.clear();
      return;
    }
    this.slot = undefined;
    // Once demanded, the request belongs to the new foreground playback.
    const abort = () => slot.abort.abort();
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    return waitForSpeech(slot.result, signal).then((result) => {
      signal.throwIfAborted();
      if (!result.ok) throw result.error;
      return result.value;
    }).finally(() => signal.removeEventListener('abort', abort));
  }

  clear(): void {
    const slot = this.slot;
    this.slot = undefined;
    slot?.abort.abort();
  }
}
