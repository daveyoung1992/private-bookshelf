import { setTimeout as sleep } from 'node:timers/promises';
import { AudioFlights } from './audio-flights.ts';
import { isVersionedChapter, segmentId } from './audio-identity.ts';
import { AudioJobError, AudioJobVoiceUnavailable, AudioJobWait, type AudioJobRenderRequest, type AudioJobRenderResult, type AudioJobReplacement } from './audio-jobs.ts';
import { ManagedTtsRoutingError, type ManagedSpeakRequest, type ManagedSynthesisResult, type ManagedTtsRouter } from './managed-router.ts';
import type { SharedAudio, SharedAudioKey, SharedAudioRead, SharedAudioOptions } from './shared-audio.ts';

const MAX_GENERATION_WAIT_MS = 100_000;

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
  readonly #router: Pick<ManagedTtsRouter, 'speak' | 'canReplacePinnedVoice'>;
  readonly #flights = new AudioFlights();
  #waitingForLowWatermark = false;

  constructor(store: SharedAudio, router: Pick<ManagedTtsRouter, 'speak' | 'canReplacePinnedVoice'>) {
    this.#store = store;
    this.#router = router;
  }

  async renderJob(request: AudioJobRenderRequest): Promise<AudioJobRenderResult> {
    if (request.replacement) return this.#renderReplacement(request, request.replacement);
    const { anchor, role, signal, beforeAttempt, beforeCommit } = request;
    const roleKey = JSON.stringify(role);
    this.#checkFormat(anchor, request.format);
    const existing = this.#store.lookup(anchor);
    if (existing?.inherited || existing?.voice_independent) return { actualVoiceId: existing.actual_voice_id ?? '', inherited: true };
    if (existing?.actual_voice_id) {
      beforeCommit(existing.actual_voice_id);
      return { actualVoiceId: existing.actual_voice_id };
    }
    if (this.#store.isWriting(anchor)) {
      const generated = await this.#waitForExisting(anchor, signal);
      if (generated?.record.inherited || generated?.record.voice_independent) {
        generated.release();
        return { actualVoiceId: generated.record.actual_voice_id ?? '', inherited: true };
      }
      if (generated?.record.actual_voice_id) {
        try {
          beforeCommit(generated.record.actual_voice_id);
          return { actualVoiceId: generated.record.actual_voice_id };
        } finally { generated.release(); }
      }
      generated?.release();
      if (this.#store.pendingWork(anchor) === 'reconciliation_required') throw new AudioJobError('reconciliation_required', 409);
      throw new AudioJobWait('capacity');
    }
    if (this.#store.pendingWork(anchor) === 'reconciliation_required') throw new AudioJobError('reconciliation_required', 409);
    this.#checkBackgroundSpace();
    const lease = this.#store.reserve(anchor, estimatedWavBytes(request.text));
    if (!lease) {
      if (this.#store.pendingWork(anchor) === 'reconciliation_required') throw new AudioJobError('reconciliation_required', 409);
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
      audio = await this.#router.speak(routing);
      signal.throwIfAborted();
      const actualVoiceId = audio.actualVoiceId;
      const saved = this.#store.put(anchor, {
        ...audio, roleKey, cacheable: audio.storageAllowed, voiceIndependent: request.voiceIndependent,
        characterId: anchor.character_id, beforeCommit: () => beforeCommit(actualVoiceId),
      }, lease);
      if (!saved) throw new AudioJobError('storage_full');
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
      const saved = this.#store.putReplacement(id, anchor, {
        ...audio, roleKey: JSON.stringify(role), cacheable: audio.storageAllowed, beforeCommit: () => beforeCommit(actualVoiceId),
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

  /** Shared real-time audio must come from a storage-authorized account. */
  async generateShared(key: SharedAudioKey, role: string | null, request: ManagedSpeakRequest & { signal: AbortSignal; beforeAttempt: () => void },
    onSynthesis: (result: ManagedSynthesisResult) => void): Promise<{ audio: ManagedSynthesisResult; cacheHit: boolean }> {
    this.#checkFormat(key, request.format);
    const roleKey = JSON.stringify(role);
    let generated = false;
    const audio = await this.#flights.run(key, { signal: request.signal, authorize: request.beforeAttempt }, async (signal, authorize) => {
      const waitingOnWriter = this.#store.isWriting(key);
      const ready = this.#store.get(key) ?? (waitingOnWriter ? await this.#waitForExisting(key, signal) : null);
      if (ready) {
        try { authorize(); return storedAudio(ready); }
        finally { ready.release(); }
      }
      const lease = waitingOnWriter ? null : this.#store.reserve(key, estimatedWavBytes(request.text));
      if (!lease) {
        const raced = this.#store.get(key);
        if (raced) {
          try { authorize(); return storedAudio(raced); }
          finally { raced.release(); }
        }
        const pending = this.#store.pendingWork(key);
        if (pending === 'reconciliation_required') throw new AudioJobError(pending, 409);
        if (pending || waitingOnWriter || this.#store.isWriting(key)) throw new AudioJobError('capacity', 503);
        if (isVersionedChapter(key)) throw new AudioJobError('storage_full', 503);
      }
      let selected: ManagedSynthesisResult | undefined;
      try {
        const pinned = this.#store.chapterVoice(key, roleKey)?.actual_voice_id;
        const routing: ManagedSpeakRequest = { ...request, signal, requireStorage: true, workKey: lease ? segmentId(key) : undefined,
          preferredVoiceId: pinned ?? request.preferredVoiceId, keepVoice: !!pinned || request.keepVoice,
          beforeAttempt: () => {
            if (lease && !this.#store.canWritePart(key, lease)) throw new AudioJobError('capacity', 503);
            authorize();
          } };
        selected = await this.#router.speak(routing);
        generated = true;
        onSynthesis(selected);
        authorize();
        if (lease && !this.#store.put(key, { ...selected, roleKey, cacheable: selected.storageAllowed, beforeCommit: authorize }, lease)) {
          this.#store.failCommit(key, selected.attemptId);
        }
        return selected;
      } catch (error) {
        this.#store.failCommit(key, selected?.attemptId);
        // Legacy callers can switch to live routing only after a pre-dispatch storage rejection.
        if (!selected && !isVersionedChapter(key) && error instanceof ManagedTtsRoutingError && error.code === 'voice_storage_disabled') {
          throw new ManagedTtsRoutingError('no_candidate');
        }
        throw error;
      } finally { lease?.release(); }
    });
    if (isVersionedChapter(key) && request.keepVoice && request.preferredVoiceId && audio.actualVoiceId !== request.preferredVoiceId) {
      throw new AudioJobError('voice_pin_mismatch', 409);
    }
    return { audio, cacheHit: !generated };
  }

  async #waitForExisting(key: SharedAudioKey, signal: AbortSignal) {
    const deadline = Date.now() + MAX_GENERATION_WAIT_MS;
    while (this.#store.isWriting(key) && Date.now() < deadline) {
      await sleep(150, undefined, { signal });
      const ready = this.#store.get(key);
      if (ready) return ready;
    }
    return this.#store.get(key);
  }
}
