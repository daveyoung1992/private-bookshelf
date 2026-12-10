import type { ManagedSynthesisResult } from './managed-router.ts';
import type { SharedAudioKey } from './shared-audio.ts';

export type AudioWaiter = { signal: AbortSignal; authorize(): void };
type Flight = {
  controller: AbortController;
  callers: Set<AudioWaiter>;
  audio: Promise<ManagedSynthesisResult>;
};

/** Readers share in-flight work without sharing authorization or one reader's cancellation. */
export class AudioFlights {
  readonly #active = new Map<string, Flight>();

  run(key: SharedAudioKey, waiter: AudioWaiter,
    generate: (signal: AbortSignal, authorize: () => void) => Promise<ManagedSynthesisResult>): Promise<ManagedSynthesisResult> {
    waiter.signal.throwIfAborted();
    waiter.authorize();
    const id = JSON.stringify([key.book_id, key.content_version, key.cast_revision_id, key.chapter_ordinal, key.source, key.start, key.end]);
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
      const audio = Promise.resolve().then(() => generate(controller.signal, authorize)).finally(() => {
        if (this.#active.get(id)?.controller === controller) this.#active.delete(id);
      });
      work = { controller, callers, audio };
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
}
