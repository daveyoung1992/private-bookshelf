import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AdminInputError } from '../admin.ts';
import type { AiSettings } from '../analysis/ai-settings.ts';
import { withImmediateTransaction } from '../db.ts';
import { ProviderConfigStore, type ProviderKind } from '../provider-config-store.ts';
import type { ManagedTtsSettings } from '../tts/managed-settings.ts';
import { quotaTime, type TtsQuotaFile } from '../tts/tts-quota.ts';
import { collectAzureUsage, validAzureResourceId } from './azure-source.ts';
import { collectBalanceUsage, parseBalanceUrl, usageAmount, usageObject } from './balance-source.ts';
import { collectGatewayUsage, usageNamespace } from './gateway-source.ts';
import { UsageFetchError } from './transport.ts';
import { collectTtsUsage } from './tts-sources.ts';
import type { ProviderUsageReading, ProviderUsageSnapshot, UsageSource } from './types.ts';

const REFRESH_MS = 5 * 60_000;
const STALE_MS = 3 * REFRESH_MS;
const MAX_FAILURE_DELAY_MS = 60 * 60_000;
const MANUAL_COOLDOWN_MS = 10_000;
const MAX_INFLIGHT = 3;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

type SavedConfig =
  | { source: 'none' }
  | { source: 'gateway'; base_url: string }
  | { source: 'balance_url'; url: string }
  | { source: 'azure_monitor'; tenant_id: string; client_id: string; resource_id: string; monthly_limit?: number };

type SourcePlan = {
  source: UsageSource;
  identity: string;
  collect?: (signal: AbortSignal) => Promise<ProviderUsageReading>;
  unsupported?: boolean;
};
type SnapshotRow = {
  identity: string;
  snapshot_json: string | null;
  as_of: number | null;
  fetched_at: number | null;
  checked_at: number;
  next_at: number;
  failures: number;
  error: string | null;
};

function timestamp(value: number | null | undefined) {
  return value == null ? null : new Date(value).toISOString();
}

function fingerprint(...fields: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export class ProviderUsageNotFound extends Error {
  constructor() { super('provider account not found'); }
}

export class ProviderUsage {
  readonly #db: DatabaseSync;
  readonly #store: ProviderConfigStore;
  readonly #ai: AiSettings;
  readonly #tts: ManagedTtsSettings;
  readonly #signal = new AbortController();
  readonly #inflight = new Map<string, { identity: string; result: Promise<ProviderUsageSnapshot> }>();
  readonly #now: () => number;
  #timer?: ReturnType<typeof setInterval>;
  #nextAccount = 0;

  constructor(db: DatabaseSync, dbPath: string, ai: AiSettings, tts: ManagedTtsSettings, now = Date.now) {
    this.#db = db;
    this.#store = new ProviderConfigStore(db, dbPath, 'usage');
    this.#ai = ai;
    this.#tts = tts;
    this.#now = now;
    db.exec(`CREATE TABLE IF NOT EXISTS provider_usage_snapshots (
      kind TEXT NOT NULL, account_id TEXT NOT NULL, identity TEXT NOT NULL, snapshot_json TEXT,
      as_of INTEGER, fetched_at INTEGER, checked_at INTEGER NOT NULL, next_at INTEGER NOT NULL,
      failures INTEGER NOT NULL DEFAULT 0, error TEXT, PRIMARY KEY(kind, account_id)
    )`);
  }

  start(): void {
    if (this.#timer || this.#signal.signal.aborted) return;
    this.#timer = setInterval(() => {
      try { this.#collectDue(); }
      catch { console.warn('[private-bookshelf] provider usage scheduler could not read its accounts'); }
    }, 30_000).unref();
  }

  close(): void {
    clearInterval(this.#timer);
    this.#signal.abort();
  }

  #saved(kind: ProviderKind, id: string) {
    const saved = this.#store.get(kind, id);
    const config = usageObject(saved?.config);
    // Some installations stored the API namespace as the source identifier.
    if (saved && kind === 'ai' && typeof config?.base_url === 'string' && config.source === usageNamespace()) {
      return { ...saved, config: { ...config, source: 'gateway' } };
    }
    return saved;
  }

  config(kind: ProviderKind, id: string) {
    this.#assertAccount(kind, id);
    const saved = this.#saved(kind, id);
    const config = (saved?.config ?? { source: 'none' }) as SavedConfig;
    return { ...(config.source === 'gateway' ? { source: config.source } : config), credential_configured: !!saved?.credential };
  }

  saveConfig(kind: ProviderKind, id: string, body: unknown) {
    const provider = this.#assertAccount(kind, id);
    const input = usageObject(body);
    const source = input?.source;
    const fields = source === 'balance_url' ? ['source', 'url', 'credential']
      : source === 'azure_monitor' ? ['source', 'tenant_id', 'client_id', 'resource_id', 'monthly_limit', 'credential']
      : source === 'gateway' ? ['source', 'credential'] : ['source'];
    if (!input || Object.keys(input).some((key) => !fields.includes(key))) throw new AdminInputError('invalid usage source fields');
    const credential = input.credential === '' ? null : input.credential;
    if (credential !== undefined && credential !== null &&
      (typeof credential !== 'string' || credential.length > 4096 || !/^[\x21-\x7e]+$/u.test(credential))) {
      throw new AdminInputError('invalid usage credential');
    }
    let config: SavedConfig;
    if (source === 'none') config = { source };
    else if (source === 'gateway' && kind === 'ai') config = { source, base_url: this.#ai.accountConfig(id).base_url };
    else if (source === 'balance_url' && kind === 'ai') {
      const url = parseBalanceUrl(input.url);
      if (!url) throw new AdminInputError('use an HTTPS balance URL or an HTTP loopback or private IP, without query or credentials');
      config = { source, url };
    } else if (source === 'azure_monitor' && provider === 'azure') {
      const { tenant_id, client_id, resource_id, monthly_limit } = input;
      if (typeof tenant_id !== 'string' || !UUID.test(tenant_id) || typeof client_id !== 'string' || !UUID.test(client_id) ||
          typeof resource_id !== 'string' || !validAzureResourceId(resource_id) ||
          (monthly_limit !== undefined && (!(typeof monthly_limit === 'number' && Number.isSafeInteger(monthly_limit)) || monthly_limit <= 0))) {
        throw new AdminInputError('invalid Azure Monitor configuration');
      }
      config = { source, tenant_id, client_id, resource_id, monthly_limit };
    } else throw new AdminInputError('usage source is incompatible with this account');
    return withImmediateTransaction(this.#db, () => {
      const previous = this.#saved(kind, id);
      const old = previous?.config as SavedConfig | undefined;
      let targetChanged = old?.source !== config.source;
      if (old?.source === 'balance_url' && config.source === 'balance_url') targetChanged ||= old.url !== config.url;
      if (old?.source === 'gateway' && config.source === 'gateway') targetChanged ||= old.base_url !== config.base_url;
      if (old?.source === 'azure_monitor' && config.source === 'azure_monitor') {
        targetChanged ||= old.tenant_id !== config.tenant_id || old.client_id !== config.client_id || old.resource_id !== config.resource_id;
      }
      if (targetChanged && config.source !== 'none' && previous?.credential && credential === undefined) {
        throw new AdminInputError('enter the usage credential again when changing the connection target');
      }
      this.#store.set(kind, id, config, config.source === 'none' ? null : credential);
      return this.config(kind, id);
    });
  }

  snapshot(kind: ProviderKind, id: string): ProviderUsageSnapshot {
    const plan = this.#plan(kind, id);
    const row = this.#currentRow(kind, id, plan.identity);
    const reading = row?.snapshot_json ? JSON.parse(row.snapshot_json) as ProviderUsageReading : undefined;
    const now = this.#now();
    const stale = !!reading && !!row && (row.error !== null || row.fetched_at === null || row.fetched_at + STALE_MS <= now);
    return {
      source: plan.source,
      status: plan.unsupported ? 'unsupported' : !plan.collect ? 'not_configured' : stale ? 'stale'
        : reading ? reading.status ?? 'known' : 'unavailable',
      as_of: timestamp(row?.as_of), checked_at: timestamp(row?.checked_at), next_check_at: timestamp(row?.next_at),
      windows: (reading?.windows ?? []).map((window) => {
        const reset = quotaTime(window.reset_at);
        if (reset !== null && reset <= now) return { ...window, used: undefined, used_percent: undefined, exhausted: undefined };
        return window;
      }),
      balance: reading?.balance ?? null, metrics: reading?.metrics ?? [], error: row?.error ?? null,
    };
  }

  async refresh(kind: ProviderKind, id: string, manual = true): Promise<ProviderUsageSnapshot> {
    const plan = this.#plan(kind, id);
    const active = this.#inflight.get(`${kind}:${id}`);
    if (active) return active.identity === plan.identity ? active.result : this.snapshot(kind, id);
    const row = this.#currentRow(kind, id, plan.identity);
    if (!plan.collect || this.#signal.signal.aborted || this.#inflight.size >= MAX_INFLIGHT ||
        (row && (manual ? row.checked_at + MANUAL_COOLDOWN_MS : row.next_at) > this.#now())) return this.snapshot(kind, id);
    const key = `${kind}:${id}`;
    const result = this.#refresh(kind, id, plan, plan.collect, row).finally(() => this.#inflight.delete(key));
    this.#inflight.set(key, { identity: plan.identity, result });
    return result;
  }

  /** Read only stored, current and adapter-verified data. Routing never fetches remote usage inline. */
  quota(id: string): TtsQuotaFile | null {
    if (!this.#tts.listRoutingAccounts().some((account) => account.id === id && account.enabled)) return null;
    const plan = this.#plan('tts', id);
    const row = this.#currentRow('tts', id, plan.identity);
    if (!row?.snapshot_json || row.error || !plan.collect || row.fetched_at === null || row.as_of === null ||
        row.fetched_at + STALE_MS <= this.#now()) return null;
    const { routing } = JSON.parse(row.snapshot_json) as ProviderUsageReading;
    return routing ? { ...routing, as_of: timestamp(row.as_of)!, valid_until: timestamp(row.fetched_at + STALE_MS)! } : null;
  }

  #currentRow(kind: ProviderKind, id: string, identity: string): SnapshotRow | undefined {
    return this.#db.prepare(`SELECT * FROM provider_usage_snapshots WHERE kind=? AND account_id=? AND identity=?`)
      .get(kind, id, identity) as SnapshotRow | undefined;
  }

  #assertAccount(kind: ProviderKind, id: string): string | undefined {
    if (kind === 'ai') {
      if (!this.#ai.getAccounts().some((account) => account.id === id)) throw new ProviderUsageNotFound();
      return undefined;
    }
    const account = this.#tts.listRoutingAccounts().find((account) => account.id === id);
    if (!account) throw new ProviderUsageNotFound();
    return account.provider;
  }

  #plan(kind: ProviderKind, id: string): SourcePlan {
    const saved = this.#saved(kind, id);
    const config = saved?.config as SavedConfig | undefined;
    if (kind === 'ai') {
      const account = this.#ai.getAccounts().find((candidate) => candidate.id === id);
      if (!account) throw new ProviderUsageNotFound();
      if (config?.source === 'balance_url') {
        const collector = (signal: AbortSignal) => collectBalanceUsage(config.url, saved?.credential, signal);
        return { source: 'balance_url', identity: fingerprint(config, saved?.credential), collect: account.enabled ? collector : undefined };
      }
      if (config?.source === 'gateway') {
        const baseUrl = this.#ai.accountConfig(id).base_url;
        const model = account.models.find(({ enabled }) => enabled);
        const resolved = model && this.#ai.resolveModel(id, model.id);
        const key = saved?.credential ?? resolved?.apiKey;
        const collect = key && account.enabled && baseUrl === config.base_url
          ? (signal: AbortSignal) => collectGatewayUsage(baseUrl, key, signal) : undefined;
        return { source: 'gateway', identity: fingerprint(config, usageNamespace(), baseUrl, key), collect };
      }
      return { source: 'none', identity: 'none' };
    }
    const account = this.#tts.listRoutingAccounts().find((candidate) => candidate.id === id);
    if (!account) throw new ProviderUsageNotFound();
    const { connection } = account;
    if (connection.provider === 'fish' || connection.provider === 'speechify') {
      const collect = (signal: AbortSignal) => collectTtsUsage(connection, signal);
      return { source: connection.provider, identity: fingerprint(connection), collect: account.enabled ? collect : undefined };
    }
    if (connection.provider === 'azure') {
      const key = saved?.credential;
      const collect = config?.source === 'azure_monitor' && key && account.enabled
        ? (signal: AbortSignal) => collectAzureUsage({ ...config, client_secret: key }, signal) : undefined;
      return { source: 'azure_monitor', identity: fingerprint(config, key, account.connectionKey, connection.apiKey), collect };
    }
    return { source: 'none', identity: 'none', unsupported: true };
  }

  async #refresh(kind: ProviderKind, id: string, plan: SourcePlan, collect: NonNullable<SourcePlan['collect']>,
    previous: SnapshotRow | undefined): Promise<ProviderUsageSnapshot> {
    const signal = this.#signal.signal;
    let reading: ProviderUsageReading | undefined;
    let error: string | null = null;
    try { reading = await collect(signal); }
    catch (failure) { error = failure instanceof UsageFetchError ? failure.code : 'unavailable'; }
    if (signal.aborted) return { source: plan.source, status: 'unavailable', as_of: null, checked_at: null,
      next_check_at: null, windows: [], balance: null, metrics: [], error: null };
    const current = this.#plan(kind, id);
    if (current.identity === plan.identity && current.collect) {
      const now = this.#now();
      const failures = error ? Math.min((previous?.failures ?? 0) + 1, 12) : 0;
      const delay = error ? Math.min(MAX_FAILURE_DELAY_MS, REFRESH_MS * 2 ** (failures - 1)) : REFRESH_MS;
      const asOf = reading ? Math.min(quotaTime(reading.as_of) ?? now, now) : previous?.as_of ?? null;
      this.#db.prepare(`INSERT INTO provider_usage_snapshots VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(kind,account_id) DO UPDATE SET identity=excluded.identity,snapshot_json=excluded.snapshot_json,
        as_of=excluded.as_of,fetched_at=excluded.fetched_at,checked_at=excluded.checked_at,next_at=excluded.next_at,
        failures=excluded.failures,error=excluded.error`).run(kind, id, plan.identity,
        reading ? JSON.stringify(reading) : previous?.snapshot_json ?? null, asOf,
        reading ? now : previous?.fetched_at ?? null, now, now + delay, failures, error);
    }
    return this.snapshot(kind, id);
  }

  #collectDue(): void {
    const accounts = [
      ...this.#ai.getAccounts().filter(({ enabled }) => enabled).map(({ id }) => ({ kind: 'ai' as const, id })),
      ...this.#tts.listRoutingAccounts().filter(({ enabled }) => enabled).map(({ id }) => ({ kind: 'tts' as const, id })),
    ];
    for (let visited = 0; visited < accounts.length && this.#inflight.size < MAX_INFLIGHT; visited++) {
      this.#nextAccount %= accounts.length;
      const { kind, id } = accounts[this.#nextAccount++]!;
      void this.refresh(kind, id, false).catch(() => console.warn('[private-bookshelf] provider usage refresh failed'));
    }
  }
}
