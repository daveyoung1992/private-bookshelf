import { addAbortListener } from 'node:events';
import type { DatabaseSync } from 'node:sqlite';
import { assertRequestModel, requestFailure } from './ai-job-runtime.ts';
import { AiProviderError, requestAi, type AiMessage } from './ai-provider.ts';
import type { AiSettings } from './ai-settings.ts';
import { trackAiUsage, type PluginAiOrigin } from './ai-usage.ts';
import { nextModel } from './model-pool.ts';

const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_EVENT_BYTES = 64 * 1024;
const MAX_STREAM_BYTES = 2 * 1024 * 1024;

/** Configuration only. A temporary cooldown does not disable the feature. */
export function canStreamAi(settings: AiSettings): boolean {
  return nextModel(settings) !== null;
}

function availableModel(settings: AiSettings) {
  const current = nextModel(settings);
  if (!current) throw new AiProviderError('unavailable');
  if (current.cooldown) {
    const { reason } = current.cooldown;
    throw new AiProviderError(reason === 'quota' || reason === 'rate_limit' ? reason : 'unavailable');
  }
  return current;
}

export async function streamAi(db: DatabaseSync, settings: AiSettings, messages: AiMessage[], signal: AbortSignal,
  onDelta: (text: string) => Promise<void>, origin: PluginAiOrigin, beforeSend?: () => void): Promise<void> {
  signal.throwIfAborted();
  if (!origin?.pluginId?.trim() || !origin.operation?.trim()) throw new AiProviderError('invalid_request');
  const planned = availableModel(settings);
  const consumer = new AbortController();
  // Include time queued behind other requests on the same account.
  const deadline = AbortSignal.timeout(90_000);
  const requestSignal = AbortSignal.any([signal, consumer.signal, deadline]);
  try {
    await trackAiUsage(db, planned.selection, origin, (onAbortedRequest) =>
      requestAi(planned.model, messages, requestSignal, {
        stream: { maxTokens: 2048 }, onAbortedRequest,
        beforeRequest: connection => {
          assertRequestModel(planned, availableModel(settings), connection);
          // The host can revoke access while we wait for the shared account slot.
          try { beforeSend?.(); }
          catch (error) { consumer.abort(error); throw error; }
        },
      }, (response, combined, reportUsage) => readStream(response, combined, reportUsage, async text => {
        // A failed downstream write cancels this request without cooling the provider.
        try { await onDelta(text); }
        catch (error) { consumer.abort(error); throw error; }
      })));
  } catch (error) {
    signal.throwIfAborted();
    consumer.signal.throwIfAborted();
    if (deadline.aborted) throw new AiProviderError('timeout');
    if (error instanceof AiProviderError) {
      // Share cooldowns with the workers. Never schedule or send another completion here.
      if (error.usage) requestFailure(error, planned.selection, settings, 0, 1_000, true, []);
      throw error;
    }
    throw new AiProviderError('unavailable');
  }
}

async function* events(response: Response, signal: AbortSignal) {
  if (!response.body) throw new AiProviderError('invalid_output');
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  using listener = addAbortListener(signal, cancel);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let eventBytes = 0;
  let partial = '';
  let trailingCR = false;
  let data: string[] = [];
  let failed = false;
  try {
    if (!/^text\/event-stream(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '')) {
      throw new AiProviderError('invalid_output');
    }
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) throw new AiProviderError('invalid_output'); // EOF without [DONE] is incomplete.
      bytes += value.byteLength;
      if (bytes > MAX_STREAM_BYTES) throw new AiProviderError('output_limit');
      let text: string;
      try { text = decoder.decode(value, { stream: true }); }
      catch { throw new AiProviderError('invalid_output'); }
      if (!text) continue;
      if (trailingCR && text.startsWith('\n')) text = text.slice(1);
      trailingCR = text.endsWith('\r');
      const lines = text.split(/\r\n|[\r\n]/u);
      lines[0] = partial + lines[0];
      partial = lines.pop()!;
      for (const line of lines) {
        if (!line) {
          if (data.length || failed) yield { data: data.join('\n'), failed };
          data = [];
          failed = false;
          eventBytes = 0;
          continue;
        }
        eventBytes += Buffer.byteLength(line) + 1;
        if (eventBytes > MAX_EVENT_BYTES) throw new AiProviderError('output_limit');
        if (line === 'data' || line.startsWith('data:')) data.push(line.slice(5).replace(/^ /u, ''));
        if (line.startsWith('event:')) failed = line.slice(6).trim() === 'error';
      }
      if (partial.length > MAX_EVENT_BYTES) throw new AiProviderError('output_limit');
    }
  } finally {
    cancel();
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function readStream(response: Response, signal: AbortSignal, reportUsage: (value: unknown) => void,
  onDelta: (text: string) => Promise<void>) {
  let size = 0;
  let hasText = false;
  let finish: string | undefined;
  for await (const { data, failed } of events(response, signal)) {
    signal.throwIfAborted();
    if (!failed && data.trim() === '[DONE]') {
      if (finish === 'length') throw new AiProviderError('output_limit');
      if (!hasText || (finish !== undefined && finish !== 'stop')) throw new AiProviderError('invalid_output');
      return;
    }
    let frame: unknown;
    try { frame = JSON.parse(data); }
    catch { throw new AiProviderError(failed ? 'unavailable' : 'invalid_output'); }
    if (!isObject(frame)) throw new AiProviderError('invalid_output');
    if (isObject(frame.usage)) reportUsage(frame.usage);
    if (failed || frame.error) throw new AiProviderError('unavailable');
    const choices = frame.choices ?? [];
    if (!Array.isArray(choices)) throw new AiProviderError('invalid_output');
    if (isObject(frame.usage) && !choices.length) continue;
    const choice: unknown = choices[0];
    if (!isObject(choice) || finish !== undefined || (choice.index ?? 0) !== 0) throw new AiProviderError('invalid_output');
    // The provider may send a separate usage event after finish_reason, even on truncation.
    if (choice.finish_reason != null) {
      if (typeof choice.finish_reason !== 'string') throw new AiProviderError('invalid_output');
      finish = choice.finish_reason;
    }
    if (!isObject(choice.delta)) {
      if (finish && choice.delta == null) continue;
      throw new AiProviderError('invalid_output');
    }
    const text = choice.delta.content;
    if (text == null || text === '') continue;
    if (typeof text !== 'string' || !text.isWellFormed()) throw new AiProviderError('invalid_output');
    size += Buffer.byteLength(text);
    if (size > MAX_OUTPUT_BYTES) throw new AiProviderError('output_limit');
    if (text.trim()) hasText = true;
    const aborted = Promise.withResolvers<never>();
    using listener = addAbortListener(signal, () => aborted.reject(signal.reason));
    await Promise.race([onDelta(text), aborted.promise]);
  }
}
