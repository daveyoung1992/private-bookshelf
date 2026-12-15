import { segmentId } from './audio-identity.ts';
import type { ManagedSynthesisResult } from './managed-router.ts';
import type { SharedAudioKey } from './shared-audio.ts';

export type AudioWaiter = { signal: AbortSignal; authorize(): void };
export type AudioFlightOptions = { channel?: string; variant?: string };
type Flight = {
  channel: string;
  identity: string;
  controller: AbortController;
  callers: Set<AudioWaiter>;
  audio: Promise<ManagedSynthesisResult>;
};

/** Same-channel readers share in-flight work without sharing authorization or one reader's cancellation.
 * Different channels keep independent in-flight identities for the same physical segment. */
export class AudioFlights {
  readonly #active = new Map<string, Flight>();
  readonly #defaultChannel: string;

  constructor(defaultChannel = 'live') {
    this.#defaultChannel = defaultChannel;
  }

  run(key: SharedAudioKey, waiter: AudioWaiter,
    generate: (signal: AbortSignal, authorize: () => void) => Promise<ManagedSynthesisResult>,
    options: string | AudioFlightOptions = {}): Promise<ManagedSynthesisResult> {
    waiter.signal.throwIfAborted();
    waiter.authorize();
    const { channel, variant } = typeof options === 'string' ? { channel: options } : options;
    const flightChannel = channel ?? this.#defaultChannel;
    const id = JSON.stringify([flightChannel, variant ?? null, segmentId(key)]);
    let work = this.#active.get(id);
    if (!work || work.controller.signal.aborted) {
      const controller = new AbortController();
      const callers = new Set<AudioWaiter>();
      const authorize = () => {
        let failure: unknown;
        for (const caller of callers) {
          if (caller.signal.aborted) continue;
          try { caller.authorize(); return; }
          catch (error) { failure ??= error; }
        }
        throw failure ?? new DOMException('no active playback', 'AbortError');
      };
      const audio = Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return generate(controller.signal, authorize);
      }).finally(() => {
        if (this.#active.get(id)?.controller === controller) this.#active.delete(id);
      });
      work = { channel: flightChannel, identity: id, controller, callers, audio };
      this.#active.set(id, work);
    }
    const { controller, callers, audio } = work;
    callers.add(waiter);
    return new Promise((resolve, reject) => {
      const done = () => {
        waiter.signal.removeEventListener('abort', cancel);
        callers.delete(waiter);
      };
      const cancel = () => {
        done();
        if (!callers.size) controller.abort();
        reject(waiter.signal.reason);
      };
      waiter.signal.addEventListener('abort', cancel, { once: true });
      void audio.then((result) => {
        done();
        if (waiter.signal.aborted) return;
        try { waiter.authorize(); resolve(result); }
        catch (error) { reject(error); }
      }, (error) => {
        done();
        reject(error);
      });
    });
  }

  /** Explicit channel helper for background callers that want the same coalescing semantics. */
  runChannel(channel: string, key: SharedAudioKey, waiter: AudioWaiter,
    generate: (signal: AbortSignal, authorize: () => void) => Promise<ManagedSynthesisResult>,
    variant?: string): Promise<ManagedSynthesisResult> {
    return this.run(key, waiter, generate, { channel, ...(variant === undefined ? {} : { variant }) });
  }
}
