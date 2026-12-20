import { AudioFlights } from './audio-flights.ts';
import { isVersionedChapter, segmentId } from './audio-identity.ts';
import { AudioJobError, AudioJobVoiceUnavailable, AudioJobWait, type AudioJobRenderRequest, type AudioJobRenderResult, type AudioJobReplacement } from './audio-jobs.ts';
import { ManagedTtsRoutingError, type ManagedSpeakRequest, type ManagedSynthesisResult, type ManagedTtsRouter } from './managed-router.ts';
import { liveWorkKey } from './plan-work.ts';
import type {
  SharedAudio, SharedAudioInput, SharedAudioKey, SharedAudioOptions, SharedAudioRead, SharedAudioRecord,
} from './shared-audio.ts';

type CastAudioRouter = Pick<ManagedTtsRouter, 'speak' | 'canReplacePinnedVoice'> & {
  canStore?: (bookId: string, accountId: string) => boolean;
};

function estimatedWavBytes(text: string): number {
  // Reserve roughly two seconds of overhead plus one second per four code points at 48 kHz mono PCM.
  return Math.min(16 * 1024 * 1024, 96_000 * (2 + Math.ceil([...text].length / 4)));
}

export function sharedAudioOptions(env: NodeJS.ProcessEnv): SharedAudioOptions {
  const bytes = (name: string) => {
    if (env[name] === undefined) return undefined;
    const value = Number(env[name]);
    if (!/^\d+$/u.test(env[name]!) || !Number.isSafeInteger(value)) throw new Error(`${name} must be a byte count`);
    return value;
  };
  return { capacityBytes: bytes('PBS_AUDIO_MAX_BYTES'), minimumFreeBytes: bytes('PBS_AUDIO_MIN_FREE_BYTES'),
    directory: env.PBS_AUDIO_DIRECTORY?.trim() || undefined };
}

function storedAudio(read: SharedAudioRead): ManagedSynthesisResult {
  const { audio, contentType, record } = read;
  return { audio, contentType, provider: record.provider ?? 'shared',
    actualVoiceId: record.actual_voice_id ?? '', accountId: record.account_id ?? '', storageAllowed: true };
}

export class CastAudio {
  readonly #store: SharedAudio;
  readonly #router: CastAudioRouter;
  readonly #flights = new AudioFlights();
  #waitingForLowWatermark = false;

  constructor(store: SharedAudio, router: Pick<ManagedTtsRouter, 'speak' | 'canReplacePinnedVoice'> & {
    canStore?: (bookId: string, accountId: string) => boolean;
  }) {
    this.#store = store;
    this.#router = router;
  }

  #previousVoiceId(key: SharedAudioKey, roleKey: string, request: ManagedSpeakRequest): string | undefined {
    // Exclusions belong to replacement jobs. Leave their member selection to the router.
    if (!request.voiceId.startsWith('group:') || request.bookId !== key.book_id || request.keepVoice || request.excludedVoiceId) {
      return undefined;
    }
    return this.#store.previousChapterVoiceId(key, roleKey);
  }

  async renderJob(request: AudioJobRenderRequest): Promise<AudioJobRenderResult> {
    if (request.replacement) return this.#renderReplacement(request, request.replacement);
    const { anchor, role, signal, beforeAttempt, beforeCommit } = request;
    const roleKey = JSON.stringify(role);
    this.#checkFormat(anchor, request.format);
    const existing = this.#store.lookup(anchor);
    if (existing?.inherited || existing?.voice_independent) {
      return { actualVoiceId: existing.actual_voice_id ?? '', inherited: true };
    }
    if (existing?.actual_voice_id) {
      beforeCommit(existing.actual_voice_id);
      return { actualVoiceId: existing.actual_voice_id };
    }
    // Never wait for the foreground channel (or another writer) to finish its long-running work.
    this.#checkBackgroundSpace();
    const lease = this.#store.reserve(anchor, estimatedWavBytes(request.text));
    if (!lease) {
      throw new AudioJobWait(this.#store.isWriting(anchor) ? 'capacity' : 'storage_full');
    }
    const pinned = (request.voiceIndependent ? undefined : this.#store.chapterVoice(anchor, roleKey)?.actual_voice_id) ?? request.preferredVoiceId;
    const routing: ManagedSpeakRequest = { ...request, preferredVoiceId: pinned, keepVoice: !!pinned,
      workKey: segmentId(anchor), beforeAttempt: () => {
        if (!this.#store.canWritePart(anchor, lease)) throw new AudioJobWait('capacity');
        beforeAttempt();
      } };
    let audio: ManagedSynthesisResult | undefined;
    try {
      // Only a current pin can constrain a racing commit or trigger a chapter replacement.
      if (!pinned && !request.voiceIndependent) routing.preferredVoiceId = this.#previousVoiceId(anchor, roleKey, request);
      audio = await this.#router.speak(routing);
      signal.throwIfAborted();
      const actualVoiceId = audio.actualVoiceId;
      if (!this.#canStore(request.bookId, audio.accountId)) throw new ManagedTtsRoutingError('voice_storage_disabled');
      const saved = this.#store.put(anchor, {
        ...audio, roleKey, cacheable: audio.storageAllowed, voiceIndependent: request.voiceIndependent,
        characterId: anchor.character_id, attemptId: audio.attemptId,
        beforeCommit: () => {
          if (!this.#canStore(request.bookId, audio!.accountId)) throw new ManagedTtsRoutingError('voice_storage_disabled');
          beforeCommit(actualVoiceId);
        },
      }, lease);
      if (!saved) {
        this.#store.failCommit(anchor, audio.attemptId);
        const raced = this.#store.lookup(anchor);
        if (raced) {
          if (this.#jobCompatible(raced, roleKey, pinned)) {
            if (!raced.inherited && !raced.voice_independent) beforeCommit(raced.actual_voice_id ?? '');
            return { actualVoiceId: raced.actual_voice_id ?? '', ...(raced.inherited || raced.voice_independent ? { inherited: true } : {}) };
          }
          if (pinned && raced.actual_voice_id && raced.actual_voice_id !== pinned) {
            throw new AudioJobError('voice_pin_mismatch');
          }
        }
        throw new AudioJobError('storage_full');
      }
      return { actualVoiceId: saved.actual_voice_id ?? actualVoiceId };
    } catch (error) {
      this.#store.failCommit(anchor, audio?.attemptId);
      if (!audio && pinned && this.#router.canReplacePinnedVoice(routing, pinned, error)) throw new AudioJobVoiceUnavailable(pinned);
      throw error;
    } finally { lease.release(); }
  }

  async #renderReplacement(request: AudioJobRenderRequest, { id, previousVoiceId }: AudioJobReplacement): Promise<{ actualVoiceId: string }> {
    if (!this.#store.renewReplacement(id)) throw new AudioJobError('voice_replacement_expired');
    const { anchor, role, signal, beforeCommit } = request;
    if (isVersionedChapter(anchor)) throw new AudioJobError('voice_replacement_expired');
    const existing = this.#store.lookupReplacement(id, anchor);
    if (existing?.actual_voice_id) {
      beforeCommit(existing.actual_voice_id);
      return { actualVoiceId: existing.actual_voice_id };
    }
    this.#checkBackgroundSpace();
    const lease = this.#store.reserveReplacement(id, anchor, estimatedWavBytes(request.text));
    if (!lease) throw new AudioJobWait('storage_full');
    let audio: ManagedSynthesisResult | undefined;
    try {
      const routing: ManagedSpeakRequest = { ...request, workKey: segmentId(anchor, `replacement:${id}`), excludedVoiceId: previousVoiceId };
      audio = await this.#router.speak(routing);
      signal.throwIfAborted();
      const actualVoiceId = audio.actualVoiceId;
      if (!this.#canStore(request.bookId, audio.accountId)) throw new ManagedTtsRoutingError('voice_storage_disabled');
      const saved = this.#store.putReplacement(id, anchor, {
        ...audio, roleKey: JSON.stringify(role), cacheable: audio.storageAllowed, attemptId: audio.attemptId,
        beforeCommit: () => {
          if (!this.#canStore(request.bookId, audio!.accountId)) throw new ManagedTtsRoutingError('voice_storage_disabled');
          beforeCommit(actualVoiceId);
        },
      }, lease);
      if (!saved?.actual_voice_id) throw new AudioJobError('storage_full');
      return { actualVoiceId: saved.actual_voice_id };
    } catch (error) {
      this.#store.failCommit(anchor, audio?.attemptId, id);
      throw error;
    } finally { lease.release(); }
  }

  #checkBackgroundSpace(): void {
    this.#waitingForLowWatermark = !this.#store.allowsBackgroundWrite(this.#waitingForLowWatermark);
    if (this.#waitingForLowWatermark) throw new AudioJobWait('storage_full');
  }

  #checkFormat(key: SharedAudioKey, format: string): void {
    if (isVersionedChapter(key) && key.format !== format) throw new ManagedTtsRoutingError('unsupported_format');
  }

  async generateShared(key: SharedAudioKey, role: string | null,
    request: ManagedSpeakRequest & { signal: AbortSignal; beforeAttempt: () => void },
    onSynthesis: (result: ManagedSynthesisResult) => void): Promise<{ audio: ManagedSynthesisResult; cacheHit: boolean }> {
    this.#checkFormat(key, request.format);
    const roleKey = JSON.stringify(role);
    let generated = false;
    const segment = segmentId(key);
    const initialPin = this.#store.chapterVoice(key, roleKey)?.actual_voice_id;
    // Same-channel readers reuse only identical targets. Voice policy and pronunciation participate in the identity.
    const variant = JSON.stringify([roleKey, request.voiceId, request.preferredVoiceId ?? null, request.keepVoice === true,
      initialPin ?? null, request.excludedVoiceId ?? null, request.reading ?? null]);
    const audio = await this.#flights.run(key, { signal: request.signal, authorize: request.beforeAttempt }, async (signal, authorize) => {
      signal.throwIfAborted();
      const ready = this.#store.get(key);
      if (ready) {
        try { authorize(); return storedAudio(ready); }
        finally { ready.release(); }
      }
      const pinned = this.#store.chapterVoice(key, roleKey)?.actual_voice_id;
      const preferredVoiceId = pinned ?? request.preferredVoiceId ?? this.#previousVoiceId(key, roleKey, request);
      const keepVoice = !!pinned || !!request.keepVoice;
      let beforeAttemptSeen = false;
      const routing: ManagedSpeakRequest = {
        ...request, signal, requireStorage: true, workKey: liveWorkKey(segment),
        preferredVoiceId, keepVoice,
        beforeAttempt: () => { beforeAttemptSeen = true; authorize(); },
        recoverClip: () => {
          const current = this.#store.get(key);
          if (!current) return null;
          try {
            if (!this.#canReuse(current.record, roleKey, keepVoice ? preferredVoiceId : undefined)) {
              throw new AudioJobError('voice_pin_mismatch', 409);
            }
            return storedAudio(current);
          } finally { current.release(); }
        },
      };
      let selected: ManagedSynthesisResult | undefined;
      try {
        // Recheck the shared inventory immediately before dispatch as well.
        const raced = this.#store.get(key);
        if (raced) {
          try { authorize(); return storedAudio(raced); }
          finally { raced.release(); }
        }
        selected = await this.#router.speak(routing);
        if (selected.recoveredFromInventory) return selected;
        generated = true;
        onSynthesis(selected);
        signal.throwIfAborted();
        authorize();
        if (request.keepVoice && request.preferredVoiceId && selected.actualVoiceId !== request.preferredVoiceId) {
          throw new AudioJobError('voice_pin_mismatch', 409);
        }
        const pinnedNow = this.#store.chapterVoice(key, roleKey)?.actual_voice_id;
        if (pinnedNow && pinnedNow !== selected.actualVoiceId) {
          // A concurrent channel already published a different fixed voice: discard this shared write.
          return this.#discardImmediate(key, selected, selected);
        }
        const existingNow = this.#store.lookup(key);
        if (existingNow) {
          const reusable = this.#canReuse(existingNow, roleKey, pinnedNow ?? (request.keepVoice ? request.preferredVoiceId : undefined));
          this.#store.failCommit(key, selected.attemptId, undefined, true);
          if (reusable) return this.#reuseStored(key, selected);
          return selected;
        }
        return this.#commitImmediate(key, roleKey, request, selected, authorize, signal);
      } catch (error) {
        if (selected) this.#store.failCommit(key, selected.attemptId, undefined, true);
        if (!selected && error instanceof ManagedTtsRoutingError && error.code === 'voice_storage_disabled') {
          // Only a pre-dispatch storage rejection may fall back to live routing without double-sending.
          if (!beforeAttemptSeen) throw new ManagedTtsRoutingError('no_candidate');
          throw new AudioJobError('voice_storage_disabled');
        }
        throw error;
      }
    }, { channel: 'live', variant });
    if (request.keepVoice && request.preferredVoiceId && audio.actualVoiceId !== request.preferredVoiceId) {
      throw new AudioJobError('voice_pin_mismatch', 409);
    }
    return { audio, cacheHit: !generated };
  }

  #commitImmediate(key: SharedAudioKey, roleKey: string, request: ManagedSpeakRequest,
    selected: ManagedSynthesisResult, authorize: () => void, signal: AbortSignal): ManagedSynthesisResult {
    if (!this.#canStore(request.bookId, selected.accountId) || selected.storageAllowed !== true) {
      return this.#discardImmediate(key, selected, selected);
    }
    let commitError: unknown;
    let saved: SharedAudioRecord | null;
    try {
      const input: SharedAudioInput = {
        ...selected,
        roleKey,
        cacheable: selected.storageAllowed,
        attemptId: selected.attemptId,
        beforeCommit: () => {
          try {
            authorize();
            if (!this.#canStore(request.bookId, selected.accountId) || selected.storageAllowed !== true) {
              throw new ManagedTtsRoutingError('voice_storage_disabled');
            }
          } catch (error) {
            commitError = error;
            throw error;
          }
        },
      };
      saved = this.#store.putImmediate(key, input);
    } catch (error) {
      this.#store.failCommit(key, selected.attemptId, undefined, true);
      if (error === commitError) {
        signal.throwIfAborted();
        if (error instanceof ManagedTtsRoutingError && error.code === 'voice_storage_disabled') return selected;
        throw error;
      }
      if (signal.aborted) throw error;
      // A confirmed storage failure must not resend the already successful provider request.
      return selected;
    }
    if (!saved) {
      this.#store.failCommit(key, selected.attemptId, undefined, true);
      const raced = this.#store.lookup(key);
      if (raced) {
        const expected = this.#store.chapterVoice(key, roleKey)?.actual_voice_id
          ?? (request.keepVoice ? request.preferredVoiceId : undefined);
        if (this.#canReuse(raced, roleKey, expected)) return this.#reuseStored(key, selected);
      }
      return selected;
    }
    const savedVoice = saved.actual_voice_id ?? selected.actualVoiceId;
    if (request.keepVoice && request.preferredVoiceId && savedVoice !== request.preferredVoiceId) {
      return this.#discardImmediate(key, selected, selected);
    }
    if (savedVoice !== selected.actualVoiceId) return this.#reuseStored(key, selected);
    return selected;
  }

  #discardImmediate(key: SharedAudioKey, selected: ManagedSynthesisResult, fallback: ManagedSynthesisResult): ManagedSynthesisResult {
    this.#store.failCommit(key, selected.attemptId, undefined, true);
    return fallback;
  }

  #reuseStored(key: SharedAudioKey, fallback: ManagedSynthesisResult): ManagedSynthesisResult {
    const read = this.#store.get(key);
    if (!read) return fallback;
    try { return storedAudio(read); }
    finally { read.release(); }
  }

  #canReuse(record: SharedAudioRecord, roleKey: string, expectedVoice: string | undefined): boolean {
    if (record.role_key != null && record.role_key !== roleKey) return false;
    if (expectedVoice && record.actual_voice_id !== expectedVoice) return false;
    return true;
  }

  #jobCompatible(record: SharedAudioRecord, roleKey: string, pinned: string | undefined): boolean {
    if (record.inherited || record.voice_independent) return true;
    if (record.role_key != null && record.role_key !== roleKey) return false;
    if (pinned && record.actual_voice_id !== pinned) return false;
    return true;
  }

  #canStore(bookId: string | null, accountId: string): boolean {
    if (bookId === null || typeof this.#router.canStore !== 'function') return false;
    return this.#router.canStore(bookId, accountId);
  }
}
