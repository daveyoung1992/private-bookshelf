import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { withImmediateTransaction } from '../db.ts';
import type { ProviderVoice } from '../types.ts';
import { TTS_STREAM_FORMAT } from './formats.ts';
import { TtsProviderError, type SynthesisRequest, type SynthesisResult, type SynthesisStreamResult } from './provider.ts';
import { quotaAllows, quotaTime, TtsQuota, TTS_RESERVATION_MS, type TtsBilling, type AccountQuotaSnapshot } from './tts-quota.ts';
import { listTtsAttemptUsage, type TtsAttemptUsage } from './usage.ts';

export type ManagedRoutingStrategy = 'order' | 'smart' | 'rotate' | 'usage' | 'pace' | 'weight' | 'fast' | 'manual' | 'free';

/** Server-only account projection. Adapters can add their own connection settings. */
export type ManagedRoutingAccount = {
  id: string;
  enabled: boolean;
  local: boolean;
  maxConcurrency: number;
  connectionKey: string;
  connection?: { provider: string; apiKey?: string };
  billing: TtsBilling;
  quotaFile?: string;
  maxChars?: number;
  allowStorage?: boolean;
  backgroundReserveChars?: number;
};

export type ManagedRoutingVoice = ProviderVoice & {
  accountId: string;
  visibility: 'standalone' | 'group_only' | 'disabled';
  free?: boolean;
};

export type ManagedRoutingGroup = {
  id: string;
  enabled: boolean;
  listed: boolean;
  routing: ManagedRoutingStrategy;
  members: readonly { voiceId: string; weight?: number }[];
  manualVoiceId?: string | null;
};

export interface ManagedRoutingSettings<Account extends ManagedRoutingAccount = ManagedRoutingAccount> {
  listRoutingAccounts(): readonly Account[];
  getRoutingVoice(id: string): ManagedRoutingVoice | null | undefined;
  getRoutingGroup(id: string): ManagedRoutingGroup | null | undefined;
  canSendBook(bookId: string, accountId: string): boolean;
}

export type ManagedSpeakRequest = Omit<SynthesisRequest, 'voice'> & {
  voiceId: string;
  bookId: string | null;
  userId: string;
  signal?: AbortSignal;
  admin?: boolean;
  /** Only server-resolved book assignments can select a hidden group. */
  castAssigned?: boolean;
  preferredVoiceId?: string;
  keepVoice?: boolean;
  excludedVoiceId?: string;
  requireStorage?: boolean;
  background?: boolean;
  /** Recheck the current user ACL and content version synchronously before each send. */
  beforeAttempt?: () => void;
};

export type ManagedRouterOptions<Account extends ManagedRoutingAccount> = {
  synthesize(account: Account, request: SynthesisRequest, signal?: AbortSignal): Promise<SynthesisResult>;
  synthesizeStream?(account: Account, request: SynthesisRequest, signal: AbortSignal): Promise<SynthesisStreamResult>;
  now?: () => number;
  officialQuota?: ConstructorParameters<typeof TtsQuota>[1];
};

export class ManagedTtsRoutingError extends Error {
  readonly code: 'voice_not_found' | 'unsupported_format' | 'no_candidate' | 'voice_storage_disabled' | 'capacity';

  constructor(code: ManagedTtsRoutingError['code']) {
    super(code);
    this.code = code;
  }
}

export type ManagedSynthesisResult = SynthesisResult & { actualVoiceId: string; accountId: string; storageAllowed: boolean };

export type ManagedTtsUsage = TtsAttemptUsage & { accounts: AccountQuotaSnapshot[] };

type Candidate<Account extends ManagedRoutingAccount> = {
  account: Account;
  connectionKey: string;
  voice: ManagedRoutingVoice;
  position: number;
  weight: number;
  quota: AccountQuotaSnapshot;
};

type AccountAvailability = { connectionKey: string; quota: AccountQuotaSnapshot } | 'capacity' | null;

type Selection<Account extends ManagedRoutingAccount> = Candidate<Account> & {
  attemptId: string;
  groupId: string | null;
  fallback: boolean;
  turn?: Turn;
};

type Turn = { lastPosition: number; weights: Map<string, number> };
const MAX_ATTEMPTS = 3;
const FOREGROUND_WAIT_MS = 8_000;
const RATE_LIMIT_COOLDOWN_MS = 30_000;
const FAILURE_COOLDOWN_MS = 15_000;

function holdKey(account: ManagedRoutingAccount): string {
  // Credentials can rotate at the same authorized destination. Old failures then stop blocking the account.
  return createHash('sha256').update(JSON.stringify([account.connectionKey, account.connection?.apiKey ?? null])).digest('hex');
}

function knownPlanReset(quota: AccountQuotaSnapshot): number {
  if (quota.billing === 'payg') return Infinity;
  return Math.min(Infinity, ...quota.windows.flatMap((window) => {
    const reset = quotaTime(window.reset_at);
    return window.exhausted === false && reset !== null ? [reset] : [];
  }));
}

function weeklyPace(quota: AccountQuotaSnapshot, now: number): number {
  const rates = quota.windows.flatMap((window) => {
    const reset = quotaTime(window.reset_at);
    return window.period === 'week' && window.used_percent !== null && reset !== null
      ? [(100 - window.used_percent) / (reset - now)] : [];
  });
  return rates.length ? Math.min(...rates) : -Infinity;
}

function quotaRetryAt(quota: AccountQuotaSnapshot, now: number): number | null {
  if (quota.billing === 'payg') return null;
  const resets = quota.windows.flatMap((window) => {
    const reset = quotaTime(window.reset_at);
    return reset !== null && reset > now ? [reset] : [];
  });
  return resets.length ? Math.min(...resets) : null;
}

function retryAt(error: TtsProviderError, quota: AccountQuotaSnapshot, now: number): number | null {
  if (error.code === 'auth') return null;
  const explicit = quotaTime(error.retryAt);
  if (explicit !== null && explicit > now) return explicit;
  if (error.code === 'quota') return quotaRetryAt(quota, now);
  return now + (error.code === 'rate_limit' ? RATE_LIMIT_COOLDOWN_MS : FAILURE_COOLDOWN_MS);
}

export class ManagedTtsRouter<Account extends ManagedRoutingAccount = ManagedRoutingAccount> {
  readonly #db: DatabaseSync;
  readonly #settings: ManagedRoutingSettings<Account>;
  readonly #options: ManagedRouterOptions<Account>;
  readonly #quota: TtsQuota;
  readonly #turns = new Map<string, Turn>();
  readonly #pendingForeground = new Map<string, number>();

  constructor(db: DatabaseSync, settings: ManagedRoutingSettings<Account>, options: ManagedRouterOptions<Account>) {
    this.#db = db;
    this.#settings = settings;
    this.#options = options;
    this.#quota = new TtsQuota(db, options.officialQuota);
  }

  async speak(request: ManagedSpeakRequest): Promise<ManagedSynthesisResult> {
    if (request.bookId !== null && !request.beforeAttempt) throw new Error('book synthesis requires beforeAttempt');
    if (request.format === TTS_STREAM_FORMAT) throw new ManagedTtsRoutingError('unsupported_format');
    const chars = [...request.text].length;
    const attempted = new Set<string>();
    let lastError: TtsProviderError | null = null;

    while (attempted.size < MAX_ATTEMPTS) {
      request.signal?.throwIfAborted();
      const busyAccounts = request.castAssigned && !request.background && attempted.size === 0
        ? new Set<string>() : undefined;
      let candidate = this.#reserve(request, chars, attempted, { busyAccounts });
      if (!candidate && busyAccounts?.size) {
        candidate = await this.#waitForCapacity(request, chars, attempted, busyAccounts);
      }
      if (!candidate) break;
      this.#preflight(request, candidate);
      if (candidate.turn && candidate.groupId) this.#turns.set(candidate.groupId, candidate.turn);
      attempted.add(candidate.account.id);
      const signal = AbortSignal.timeout(TTS_RESERVATION_MS - 30_000);
      const providerSignal = request.signal ? AbortSignal.any([request.signal, signal]) : signal;
      let result: SynthesisResult;
      try {
        result = await this.#options.synthesize(candidate.account, {
          text: request.text, voice: candidate.voice, rate: request.rate, format: request.format,
        }, providerSignal);
      } catch (failure) {
        if (request.signal?.aborted && !(failure instanceof TtsProviderError)) {
          // A client can stop after the provider received the request. Preserve
          // the potential charge without treating the cancellation as an outage.
          this.#quota.finish(candidate.attemptId, 'uncertain', 'canceled', this.#now());
          request.signal.throwIfAborted();
        }
        const error = this.#recordProviderFailure(candidate, failure, signal.aborted);
        request.signal?.throwIfAborted();
        if (error.uncertain) throw error;
        lastError = error;
        if (!candidate.fallback) break;
        continue;
      }
      this.#quota.finish(candidate.attemptId, 'succeeded', null, this.#now());
      request.signal?.throwIfAborted();
      return {
        ...result, actualVoiceId: candidate.voice.id, accountId: candidate.account.id,
        storageAllowed: candidate.account.allowStorage === true,
      };
    }
    throw lastError ?? new ManagedTtsRoutingError('no_candidate');
  }

  /** The consumer must drain through EOF and await delivery before resolving. */
  async speakStream(request: ManagedSpeakRequest, consume: (result: SynthesisStreamResult) => Promise<void>): Promise<void> {
    if (!this.#options.synthesizeStream || request.format !== TTS_STREAM_FORMAT ||
        request.castAssigned || request.requireStorage || request.background) {
      throw new ManagedTtsRoutingError('unsupported_format');
    }
    if (request.bookId !== null && !request.beforeAttempt) throw new Error('book synthesis requires beforeAttempt');
    request.signal?.throwIfAborted();
    const candidate = this.#reserve(request, [...request.text].length, new Set(), { streaming: true });
    if (!candidate) throw new ManagedTtsRoutingError('no_candidate');
    this.#preflight(request, candidate);

    const stop = new AbortController();
    const deadline = AbortSignal.timeout(TTS_RESERVATION_MS - 30_000);
    const signals = [stop.signal, deadline];
    if (request.signal) signals.push(request.signal);
    const signal = AbortSignal.any(signals);
    let result: SynthesisStreamResult;
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      result = await this.#options.synthesizeStream(candidate.account, {
        text: request.text, voice: candidate.voice, rate: request.rate, format: request.format,
      }, signal);
      reader = result.stream.getReader();
    } catch (failure) {
      stop.abort();
      if (request.signal?.aborted) {
        this.#quota.finish(candidate.attemptId, 'uncertain', 'canceled', this.#now());
        request.signal.throwIfAborted();
      }
      throw this.#recordProviderFailure(candidate, failure, deadline.aborted);
    }

    let eof = false;
    let canceled = false;
    let upstreamFailure: TtsProviderError | undefined;
    const cancelReader = () => { void reader.cancel().catch(() => undefined); };
    const aborted = Promise.withResolvers<never>();
    let onAbort!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        onAbort = () => {
          controller.error(signal.reason);
          aborted.reject(signal.reason);
        };
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (signal.aborted || canceled) return;
          if (done) {
            eof = true;
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          if (signal.aborted || canceled) return;
          upstreamFailure = error instanceof TtsProviderError ? error : new TtsProviderError('unavailable', { uncertain: true });
          controller.error(upstreamFailure);
        }
      },
      cancel() {
        canceled = true;
        cancelReader();
      },
    }, { highWaterMark: 0 });

    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const delivery = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return consume({ stream, contentType: result.contentType, provider: result.provider });
      });
      if (signal.aborted) onAbort();
      await Promise.race([aborted.promise, delivery]);
      signal.throwIfAborted();
      if (upstreamFailure) throw upstreamFailure;
      if (!eof) throw new DOMException('TTS stream consumption ended before EOF', 'AbortError');
      this.#quota.finish(candidate.attemptId, 'succeeded', null, this.#now());
    } catch (error) {
      const providerFailure = signal.aborted ? undefined : upstreamFailure;
      stop.abort(error);
      cancelReader();
      if (providerFailure) this.#recordProviderFailure(candidate, providerFailure, false, true);
      else this.#quota.finish(candidate.attemptId, 'uncertain', 'canceled', this.#now());
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
  }

  /** A chapter rebuild can spend quota only after a known failure and an eligible group substitute. */
  canReplacePinnedVoice(request: ManagedSpeakRequest, pinnedVoiceId: string, failure: unknown): boolean {
    if (!request.bookId || !request.castAssigned || !request.background || !request.requireStorage) return false;
    const knownRejection = failure instanceof TtsProviderError && !failure.uncertain &&
      (failure.code === 'auth' || failure.code === 'quota' || failure.code === 'rate_limit' || failure.code === 'unavailable');
    const storageRejection = failure instanceof ManagedTtsRoutingError && failure.code === 'voice_storage_disabled';
    const routingRejection = failure instanceof ManagedTtsRoutingError &&
      (failure.code === 'no_candidate' || failure.code === 'unsupported_format');
    if (!knownRejection && !routingRejection && !storageRejection) return false;
    return withImmediateTransaction(this.#db, () => {
      const group = this.#settings.getRoutingGroup(request.voiceId);
      if (!group?.enabled || group.routing === 'manual') return false;
      const now = this.#now();
      const chars = [...request.text].length;
      this.#quota.recoverExpired(now);
      const accounts = new Map(this.#settings.listRoutingAccounts().map((account) => [account.id, account]));
      const accountFor = (voiceId: string): Account | undefined => {
        const voice = this.#settings.getRoutingVoice(voiceId);
        if (!voice?.enabled || voice.visibility === 'disabled' || !voice.formats.includes(request.format)) return;
        const account = accounts.get(voice.accountId);
        if (account?.enabled && account.allowStorage === true && chars <= (account.maxChars ?? Infinity) &&
            this.#settings.canSendBook(request.bookId!, account.id)) return account;
      };
      if (!knownRejection && group.members.some(({ voiceId }) => voiceId === pinnedVoiceId)) {
        const currentAccount = accountFor(pinnedVoiceId);
        if (currentAccount) {
          const snapshot = this.#quota.snapshot(currentAccount, holdKey(currentAccount), now);
          // An occupied concurrency slot or an ambiguous prior timeout does not justify rebuilding audio.
          if (snapshot.holds.some(({ code }) => code === 'timeout' || code === 'invalid_output' || code === 'unavailable') ||
              quotaAllows(snapshot, chars + (currentAccount.backgroundReserveChars ?? 0))) return false;
        }
      }
      return group.members.some(({ voiceId }) => {
        if (voiceId === pinnedVoiceId) return false;
        const candidate = accountFor(voiceId);
        if (!candidate) return false;
        // A replacement for a storage-forbidden pin can wait in staging for its usable account.
        if (storageRejection) return true;
        const availability = this.#availability(candidate, request, chars, now);
        return availability !== null && availability !== 'capacity';
      });
    });
  }

  listUsage(params?: URLSearchParams): ManagedTtsUsage {
    const now = this.#now();
    return withImmediateTransaction(this.#db, () => {
      this.#quota.recoverExpired(now);
      const accounts = this.#settings.listRoutingAccounts()
        .map((account) => this.#quota.snapshot(account, holdKey(account), now));
      return { accounts, ...listTtsAttemptUsage(this.#db, params, now) };
    });
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  #preflight(request: ManagedSpeakRequest, candidate: Selection<Account>): void {
    try {
      request.beforeAttempt?.();
      request.signal?.throwIfAborted();
      if (request.bookId !== null && !this.#settings.canSendBook(request.bookId, candidate.account.id)) {
        throw new ManagedTtsRoutingError('no_candidate');
      }
      if (!this.#quota.dispatch(candidate.attemptId, this.#now())) throw new ManagedTtsRoutingError('no_candidate');
    } catch (error) {
      this.#quota.release(candidate.attemptId);
      throw error;
    }
  }

  #recordProviderFailure(candidate: Selection<Account>, failure: unknown, timedOut: boolean, bodyFailure = false): TtsProviderError {
    const error = failure instanceof TtsProviderError ? failure
      : new TtsProviderError(timedOut ? 'timeout' : 'unavailable', { uncertain: true });
    const uncertain = bodyFailure || error.uncertain || error.code === 'timeout' || error.code === 'invalid_output';
    const now = this.#now();
    withImmediateTransaction(this.#db, () => {
      this.#quota.finish(candidate.attemptId, uncertain ? 'uncertain' : 'rejected', error.code, now);
      this.#quota.hold(candidate.account.id, candidate.connectionKey, error.code, now, retryAt(error, candidate.quota, now));
    });
    return uncertain ? new TtsProviderError(error.code, { uncertain: true, retryAt: error.retryAt }) : error;
  }

  async #waitForCapacity(request: ManagedSpeakRequest, chars: number, attempted: ReadonlySet<string>, busyAccounts: Set<string>): Promise<Selection<Account> | null> {
    const deadline = performance.now() + FOREGROUND_WAIT_MS;
    let delay = 25;
    while (busyAccounts.size) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new ManagedTtsRoutingError('capacity');
      for (const id of busyAccounts) {
        this.#pendingForeground.set(id, (this.#pendingForeground.get(id) ?? 0) + 1);
      }
      try {
        await sleep(Math.min(delay, remaining), undefined, { signal: request.signal });
      } catch (error) {
        request.signal?.throwIfAborted();
        throw error;
      } finally {
        for (const id of busyAccounts) {
          const count = this.#pendingForeground.get(id)!;
          if (count === 1) this.#pendingForeground.delete(id);
          else this.#pendingForeground.set(id, count - 1);
        }
      }
      request.signal?.throwIfAborted();
      if (performance.now() >= deadline) throw new ManagedTtsRoutingError('capacity');
      // Recheck eligibility and reserve synchronously between sleeps.
      busyAccounts.clear();
      const candidate = this.#reserve(request, chars, attempted, { busyAccounts });
      if (candidate) return candidate;
      delay = Math.min(delay * 2, 100);
    }
    return null;
  }

  #reserve(request: ManagedSpeakRequest, chars: number, attempted: ReadonlySet<string>,
    { streaming = false, busyAccounts }: { streaming?: boolean; busyAccounts?: Set<string> } = {},
  ): Selection<Account> | null {
    const now = this.#now();
    return withImmediateTransaction(this.#db, () => {
      this.#quota.recoverExpired(now);
      const adminPreview = request.admin === true && request.bookId === null;
      const group = this.#settings.getRoutingGroup(request.voiceId) ?? null;
      const direct = group ? null : this.#settings.getRoutingVoice(request.voiceId);
      if (streaming && (!direct?.enabled || direct.visibility !== 'standalone' || direct.provider !== 'azure')) {
        throw new ManagedTtsRoutingError('voice_not_found');
      }
      if (group ? !group.enabled || (!group.listed && !adminPreview && !(request.castAssigned && request.bookId !== null))
        : !direct?.enabled || (direct.visibility !== 'standalone' && !(adminPreview && direct.visibility === 'group_only'))) {
        // A target that disappears during fallback is not usable for further sends.
        if (attempted.size) return null;
        throw new ManagedTtsRoutingError('voice_not_found');
      }
      let members = group?.members ?? [{ voiceId: request.voiceId, weight: 1 }];
      if (group?.routing === 'manual') members = members.filter(({ voiceId }) => voiceId === group.manualVoiceId);
      if (request.keepVoice && request.preferredVoiceId) {
        members = members.filter(({ voiceId }) => voiceId === request.preferredVoiceId);
      }
      if (request.excludedVoiceId) members = members.filter(({ voiceId }) => voiceId !== request.excludedVoiceId);
      const accounts = new Map(this.#settings.listRoutingAccounts().map((account) => [account.id, account]));
      const available = new Map<string, AccountAvailability>();
      const candidates: Candidate<Account>[] = [];
      let foundVoice = false;
      let foundFormat = false;
      let storageForbidden = false;
      for (const [position, { voiceId, weight }] of members.entries()) {
        const voice = direct ?? this.#settings.getRoutingVoice(voiceId);
        if (!voice?.enabled || voice.visibility === 'disabled') continue;
        foundVoice = true;
        // Raw PCM is a transport capability of Azure, independent of the buffered formats.
        if (!streaming && !voice.formats.includes(request.format)) continue;
        foundFormat = true;
        const account = accounts.get(voice.accountId);
        if (!account?.enabled || (streaming && account.connection?.provider !== 'azure') ||
            attempted.has(account.id) || chars > (account.maxChars ?? Infinity) ||
            (request.bookId !== null && !this.#settings.canSendBook(request.bookId, account.id))) continue;
        if (request.requireStorage && account.allowStorage !== true) {
          storageForbidden = true;
          continue;
        }
        if (!available.has(account.id)) {
          available.set(account.id, this.#availability(account, request, chars, now));
        }
        const eligibility = available.get(account.id);
        if (eligibility === 'capacity') busyAccounts?.add(account.id);
        else if (eligibility) candidates.push({ account, voice, position, weight: weight ?? 1, ...eligibility });
      }
      if (!foundFormat && foundVoice && attempted.size === 0) {
        throw new ManagedTtsRoutingError('unsupported_format');
      }
      if (!candidates.length) {
        if (!attempted.size && request.requireStorage) {
          if (storageForbidden && !available.size) throw new ManagedTtsRoutingError('voice_storage_disabled');
          if (request.background && [...available.values()].includes('capacity')) throw new ManagedTtsRoutingError('capacity');
        }
        return null;
      }
      const preferred = candidates.find(({ voice }) => voice.id === request.preferredVoiceId);
      const { candidate, turn } = preferred ? { candidate: preferred, turn: undefined } : this.#choose(candidates, group, now);
      const attemptId = randomUUID();
      this.#quota.reserve({
        id: attemptId, accountId: candidate.account.id, voiceId: candidate.voice.id,
        groupId: group?.id ?? null, bookId: request.bookId, userId: request.userId, chars,
        provider: candidate.account.connection?.provider ?? candidate.voice.provider,
      }, now);
      return { ...candidate, attemptId, groupId: group?.id ?? null, fallback: !!group && group.routing !== 'manual' && !(request.keepVoice && request.preferredVoiceId), turn };
    });
  }

  #availability(account: Account, request: ManagedSpeakRequest, chars: number, now: number): AccountAvailability {
    const key = holdKey(account);
    const quota = this.#quota.snapshot(account, key, now);
    const reserve = request.background ? account.backgroundReserveChars ?? 0 : 0;
    if (!quotaAllows(quota, chars + reserve)) return null;
    const concurrent = request.background ? Math.max(1, account.maxConcurrency - 1) : account.maxConcurrency;
    if ((request.background && this.#pendingForeground.has(account.id)) ||
        this.#quota.inFlight(account.id) >= concurrent) return 'capacity';
    return { connectionKey: key, quota };
  }

  #choose(candidates: Candidate<Account>[], group: ManagedRoutingGroup | null, now: number): { candidate: Candidate<Account>; turn?: Turn } {
    const previous = group ? this.#turns.get(group.id) : undefined;
    switch (group?.routing) {
      case 'rotate': {
        const candidate = candidates.find((member) => member.position > (previous?.lastPosition ?? -1)) ?? candidates[0];
        return { candidate, turn: { lastPosition: candidate.position, weights: new Map() } };
      }
      case 'weight': {
        // Smooth weighted round robin. Ineligible members accrue no turns while excluded.
        const scores = new Map<string, number>();
        let total = 0;
        let candidate = candidates[0];
        let best = -Infinity;
        for (const member of candidates) {
          const score = (previous?.weights.get(member.voice.id) ?? 0) + member.weight;
          scores.set(member.voice.id, score);
          total += member.weight;
          if (score > best) {
            best = score;
            candidate = member;
          }
        }
        scores.set(candidate.voice.id, best - total);
        return { candidate, turn: { lastPosition: candidate.position, weights: scores } };
      }
      case 'smart': return { candidate: least(candidates, ({ quota }) => knownPlanReset(quota)) };
      case 'usage': return { candidate: least(candidates, ({ quota }) => {
        const used = quota.windows.flatMap((window) => window.used_percent === null ? [] : [window.used_percent]);
        return used.length ? Math.max(...used) : Infinity;
      }) };
      case 'pace': return { candidate: least(candidates, ({ quota }) => -weeklyPace(quota, now)) };
      case 'fast': return { candidate: least(candidates, ({ account, voice }) => this.#quota.recentLatency(account.id, voice.id, now) ?? Infinity) };
      case 'free': return { candidate: least(candidates, ({ voice }) => voice.free ? 0 : 1) };
      default: return { candidate: candidates[0] };
    }
  }
}

function least<T>(items: readonly T[], score: (item: T) => number): T {
  let result = items[0];
  let best = score(result);
  for (const item of items.slice(1)) {
    const rank = score(item);
    if (rank < best) {
      result = item;
      best = rank;
    }
  }
  return result;
}
