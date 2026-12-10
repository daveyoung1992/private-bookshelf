import { createHash, randomBytes } from "node:crypto";
import { isLocalProviderHost } from '../local-endpoints.ts';
import type { DatabaseSync } from "node:sqlite";
import { AdminInputError } from "../admin.ts";
import { withImmediateTransaction } from "../db.ts";
import type { ProviderConfigStore } from "../provider-config-store.ts";
import { AiModelCatalogError, fetchAiModelCatalog, isAiCatalogModelId, type AiModelCatalogEntry } from "./ai-model-catalog.ts";

export class AiSettingsNotFoundError extends Error {}

export type AiModelSelection = { account_id: string; model_id: string };
export type AiBookPolicy = { book_id: string; allowed_account_ids: string[] };
export type AiTestStatus = "ok" | "failed";
export type AiTestResult = { status: AiTestStatus; checked_at: string };

type ModelConfig = { id: string; label: string; structured: boolean };
export type AiModelDto = ModelConfig & { enabled: boolean };
export type AiAccountConfigDto = {
  id: string;
  label: string;
  base_url: string;
  local: boolean;
  credential_configured: boolean;
};
export type AiAccountDto = {
  id: string;
  label: string;
  local: boolean;
  enabled: boolean;
  models: AiModelDto[];
  last_test: AiTestResult | null;
  usage: { quota: "unknown"; balance: "unknown" };
};

/** Server-only connection settings. Send no redirects and report only sanitized failures. */
export type ResolvedAiModel = {
  accountId: string;
  modelId: string;
  baseUrl: string;
  apiKey: string | undefined;
  /** Pin this value when creating a job and compare it before every upstream call. */
  connectionKey: string;
  local: boolean;
  structured: boolean;
};

type AccountConnection = {
  label: string;
  local: boolean;
  baseUrl: string;
  apiKeyEnv?: string;
  targetHash: string;
};

type AccountConfig = AccountConnection & { id: string; models: Map<string, ModelConfig> };
type EffectiveAccount = AccountConfig & { storedCredential: string | null | undefined };
type AccountOverlay = { account?: AccountConnection; models?: ModelConfig[] };
type StoredAccount = NonNullable<ReturnType<ProviderConfigStore["get"]>>;
type ValidationError = (field: string, requirement: string) => never;

type AccountState = {
  enabled: number;
  test_status: AiTestStatus | null;
  tested_at: string | null;
  test_target: string | null;
};

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function configError(field: string, requirement: string): never {
  throw new Error(`PBS_AI_ACCOUNTS ${field} ${requirement}`);
}

function adminConfigError(field: string, requirement: string): never {
  throw new AdminInputError(`${field} ${requirement}`);
}

function configText(value: unknown, field: string, fail: ValidationError = configError): string {
  if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    return fail(field, "must be a nonempty string without control characters");
  }
  return value.trim();
}

function parseBaseUrl(value: unknown, local: boolean, field: string, fail: ValidationError = configError): string {
  // Reject ambiguous URL spellings before WHATWG parsing can normalize them.
  const authority = typeof value === "string" && /^https?:\/\/([^/]+)/i.exec(value);
  if (typeof value !== "string" || !authority || authority[1].includes("@") || /[\s\x00-\x1f\x7f\\?#]/.test(value)) {
    return fail(field, "must be an absolute HTTP(S) URL without userinfo, query or fragment");
  }
  const url = URL.parse(value);
  if (!url || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) {
    return fail(field, local ? "must use HTTP(S)" : "must use HTTPS for external accounts");
  }
  if (url.protocol === "http:" && !isLocalProviderHost(url.hostname)) {
    return fail(field, "HTTP must use localhost or a private IP address");
  }
  if (local && !isLocalProviderHost(url.hostname)) {
    return fail(field, "local accounts must use localhost or a private IP address");
  }
  return url.href.replace(/\/+$/, "");
}

function loadAccounts(raw: string | undefined): Map<string, AccountConfig> {
  const accounts = new Map<string, AccountConfig>();
  if (!raw?.trim()) return accounts;

  let catalog: unknown;
  try {
    catalog = JSON.parse(raw);
  } catch {
    throw new Error("PBS_AI_ACCOUNTS must contain valid JSON");
  }
  if (!Array.isArray(catalog)) configError("catalog", "must be an array");

  for (const [index, entry] of catalog.entries()) {
    const path = `[${index}]`;
    const account = record(entry);
    if (!account) configError(path, "must be an object");
    const id = configText(account.id, `${path}.id`);
    if (accounts.has(id)) configError(`${path}.id`, "must be unique");
    const label = configText(account.label, `${path}.label`);
    const local = account.local;
    if (typeof local !== "boolean") configError(`${path}.local`, "must be a boolean");
    const baseUrl = parseBaseUrl(account.base_url, local, `${path}.base_url`);
    const apiKeyEnv = account.api_key_env;
    if (apiKeyEnv !== undefined && (typeof apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv))) {
      configError(`${path}.api_key_env`, "must be an environment variable name");
    }

    if (!Array.isArray(account.models)) configError(`${path}.models`, "must be an array");
    const models = new Map<string, ModelConfig>();
    for (const [modelIndex, modelEntry] of account.models.entries()) {
      const modelPath = `${path}.models[${modelIndex}]`;
      const model = record(modelEntry);
      if (!model) configError(modelPath, "must be an object");
      const modelId = configText(model.id, `${modelPath}.id`);
      if (models.has(modelId)) configError(`${modelPath}.id`, "must be unique within the account");
      if (typeof model.structured !== "boolean") configError(`${modelPath}.structured`, "must be a boolean");
      models.set(modelId, { id: modelId, label: configText(model.label, `${modelPath}.label`), structured: model.structured });
    }

    // Bind grants and probes to the configured destination, including the credential reference.
    // Rotating the value in the same environment variable keeps existing grants valid.
    const targetHash = createHash("sha256").update(JSON.stringify([baseUrl, local, apiKeyEnv])).digest("hex");
    accounts.set(id, { id, label, local, baseUrl, apiKeyEnv, targetHash, models });
  }
  return accounts;
}

function input(body: unknown, fields: string[]): Record<string, unknown> {
  const value = record(body);
  if (!value || Object.keys(value).some((key) => !fields.includes(key))) {
    throw new AdminInputError("invalid AI settings fields");
  }
  return value;
}

function readEnabled(body: unknown): boolean {
  const { enabled } = input(body, ["enabled"]);
  if (typeof enabled !== "boolean") throw new AdminInputError("enabled must be a boolean");
  return enabled;
}

function readId(value: unknown, expected?: string): string {
  if (value === undefined && expected !== undefined) return expected;
  const id = configText(value, "id", adminConfigError);
  if (expected !== undefined && id !== expected) throw new AdminInputError("id must match the path");
  return id;
}

function readAccountConfig(body: unknown, expected?: string) {
  const value = input(body, ["id", "label", "local", "base_url", "api_key"]);
  const id = readId(value.id, expected);
  const { local } = value;
  if (typeof local !== "boolean") throw new AdminInputError("local must be a boolean");
  return {
    id, local,
    label: configText(value.label, "label", adminConfigError),
    baseUrl: parseBaseUrl(value.base_url, local, "base_url", adminConfigError),
    credential: readCredential(value.api_key),
  };
}

function readCredential(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 4096 || !/^[\x21-\x7e]+$/.test(value)) {
    throw new AdminInputError("api_key must be a printable ASCII string of at most 4096 characters or an explicit clear");
  }
  return value;
}

function readModelConfig(body: unknown, expected?: string): ModelConfig {
  const value = input(body, ["id", "label", "structured"]);
  const id = readId(value.id === undefined ? expected : value.id);
  if (typeof value.structured !== "boolean") throw new AdminInputError("structured must be a boolean");
  return { id, label: configText(value.label, "label", adminConfigError), structured: value.structured };
}

export class AiSettings {
  readonly #db: DatabaseSync;
  readonly #env: NodeJS.ProcessEnv;
  readonly #deploymentAccounts: Map<string, AccountConfig>;
  readonly #store: ProviderConfigStore | undefined;

  constructor(db: DatabaseSync, env: NodeJS.ProcessEnv = process.env, store?: ProviderConfigStore) {
    this.#db = db;
    this.#env = env;
    this.#deploymentAccounts = loadAccounts(env.PBS_AI_ACCOUNTS);
    this.#store = store;
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_account_settings (
        account_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        test_status TEXT CHECK (test_status IN ('ok', 'failed')),
        tested_at TEXT,
        test_target TEXT
      );
      CREATE TABLE IF NOT EXISTS ai_model_settings (
        account_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        PRIMARY KEY (account_id, model_id)
      );
      CREATE TABLE IF NOT EXISTS ai_default_model (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        account_id TEXT NOT NULL,
        model_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_book_grants (
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL,
        target_hash TEXT NOT NULL,
        PRIMARY KEY (book_id, account_id)
      );
    `);
  }

  getAccounts(): AiAccountDto[] {
    const stored = new Map(this.#store?.list("ai").map((row) => [row.id, row]));
    const ids = new Set([...this.#deploymentAccounts.keys(), ...stored.keys()]);
    const accounts: AiAccountDto[] = [];
    for (const id of ids) {
      const account = this.#effectiveAccount(id, stored.get(id));
      if (account) accounts.push(this.#accountDto(account));
    }
    return accounts;
  }

  accountConfig(id: string): AiAccountConfigDto {
    return this.#accountConfigDto(this.#requireAccount(id));
  }

  createAccount(body: unknown): AiAccountConfigDto {
    const { id, label, local, baseUrl, credential } = readAccountConfig(body);
    const store = this.#requireStore();
    return withImmediateTransaction(this.#db, () => {
      if (store.get("ai", id) || this.#deploymentAccounts.has(id)) {
        throw new AdminInputError("AI account id already exists");
      }
      const account = { label, local, baseUrl, targetHash: randomBytes(32).toString("hex") };
      store.set("ai", id, { account } satisfies AccountOverlay, credential);
      return this.accountConfig(id);
    });
  }

  saveAccountConfig(id: string, body: unknown): AiAccountConfigDto {
    const { label, local, baseUrl, credential } = readAccountConfig(body, id);
    const store = this.#requireStore();
    return withImmediateTransaction(this.#db, () => {
      const stored = store.get("ai", id) ?? undefined;
      const existing = this.#effectiveAccount(id, stored);
      if (!existing) throw new AiSettingsNotFoundError("AI account not found");
      const hadCredential = typeof existing.storedCredential === "string" || existing.apiKeyEnv !== undefined;
      const targetChanged = existing.baseUrl !== baseUrl || existing.local !== local;
      if (targetChanged && hadCredential && credential === undefined) {
        throw new AdminInputError("api_key must be explicitly set or cleared when the AI target changes");
      }
      const credentialPresenceChanged = credential !== undefined && hadCredential !== (credential !== null);
      const account: AccountConnection = {
        label, local, baseUrl,
        apiKeyEnv: credential === undefined ? existing.apiKeyEnv : undefined,
        // A destination change invalidates grants and jobs, including when returning to a prior URL.
        targetHash: targetChanged || credentialPresenceChanged ? randomBytes(32).toString("hex") : existing.targetHash,
      };
      store.set("ai", id, { ...this.#overlay(stored), account } satisfies AccountOverlay, credential);
      return this.accountConfig(id);
    });
  }

  async availableModels(accountId: string, signal?: AbortSignal): Promise<AiModelCatalogEntry[]> {
    const account = this.#requireAccount(accountId);
    const apiKey = this.#credential(account);
    if (account.apiKeyEnv !== undefined && !apiKey) throw new AiModelCatalogError("auth");
    return fetchAiModelCatalog({ baseUrl: account.baseUrl, apiKey }, signal);
  }

  createModel(accountId: string, body: unknown): AiModelDto {
    return this.#writeModel(accountId, readModelConfig(body));
  }

  saveModelConfig(accountId: string, modelId: string, body: unknown): AiModelDto {
    return this.#writeModel(accountId, readModelConfig(body, modelId), modelId);
  }

  updateAccount(id: string, body: unknown): AiAccountDto {
    const account = this.#requireAccount(id);
    const enabled = readEnabled(body);
    this.#db.prepare(`INSERT INTO ai_account_settings (account_id, enabled) VALUES (?, ?)
      ON CONFLICT (account_id) DO UPDATE SET enabled = excluded.enabled`).run(id, Number(enabled));
    return this.#accountDto(account);
  }

  updateModel(accountId: string, modelId: string, body: unknown): AiModelDto {
    const model = this.#requireAccount(accountId).models.get(modelId);
    if (!model) throw new AiSettingsNotFoundError("AI model not found");
    const enabled = readEnabled(body);
    this.#setModelEnabled(accountId, modelId, enabled);
    return { ...model, enabled };
  }

  /** The saved selection survives temporary unavailability. resolveModel checks current availability. */
  getDefault(): AiModelSelection | null {
    const row = this.#db.prepare("SELECT account_id, model_id FROM ai_default_model WHERE singleton = 1")
      .get() as AiModelSelection | undefined;
    return row ? { ...row } : null;
  }

  setDefault(body: unknown): AiModelSelection | null {
    if (body === null) {
      this.#db.prepare("DELETE FROM ai_default_model WHERE singleton = 1").run();
      return null;
    }
    const { account_id, model_id } = input(body, ["account_id", "model_id"]);
    if (typeof account_id !== "string" || typeof model_id !== "string") {
      throw new AdminInputError("account_id and model_id must be strings");
    }
    return withImmediateTransaction(this.#db, () => {
      const model = this.#findAccount(account_id)?.models.get(model_id);
      if (!model?.structured || !this.#modelEnabled(account_id, model_id)) {
        throw new AdminInputError("default analysis model must be enabled and support structured output");
      }
      this.#db.prepare(`INSERT INTO ai_default_model (singleton, account_id, model_id) VALUES (1, ?, ?)
        ON CONFLICT (singleton) DO UPDATE SET account_id = excluded.account_id, model_id = excluded.model_id`)
        .run(account_id, model_id);
      return { account_id, model_id };
    });
  }

  getBookPolicy(bookId: string): AiBookPolicy {
    this.#requireBook(bookId);
    const rows = this.#db.prepare("SELECT account_id, target_hash FROM ai_book_grants WHERE book_id = ? ORDER BY account_id")
      .all(bookId) as Array<{ account_id: string; target_hash: string }>;
    const allowed = rows.filter(({ account_id, target_hash }) => this.#findAccount(account_id)?.targetHash === target_hash);
    return { book_id: bookId, allowed_account_ids: allowed.map(({ account_id }) => account_id) };
  }

  setBookPolicy(bookId: string, body: unknown): AiBookPolicy {
    const { allowed_account_ids } = input(body, ["allowed_account_ids"]);
    if (!Array.isArray(allowed_account_ids)) throw new AdminInputError("allowed_account_ids must be an array");
    return withImmediateTransaction(this.#db, () => {
      const grants = new Map<string, string>();
      for (const id of allowed_account_ids) {
        const account = typeof id === "string" ? this.#findAccount(id) : undefined;
        if (!account || account.local) throw new AdminInputError("book grants must reference configured external AI accounts");
        grants.set(account.id, account.targetHash);
      }
      this.#requireBook(bookId);
      this.#db.prepare("DELETE FROM ai_book_grants WHERE book_id = ?").run(bookId);
      const insert = this.#db.prepare("INSERT INTO ai_book_grants (book_id, account_id, target_hash) VALUES (?, ?, ?)");
      for (const [id, target] of grants) insert.run(bookId, id, target);
      return this.getBookPolicy(bookId);
    });
  }

  /** Checks the disclosure policy. Model availability is checked separately by resolveModel. */
  checkBookAccess(bookId: string, accountId: string): boolean {
    const account = this.#findAccount(accountId);
    if (!account) return false;
    if (account.local) return this.#bookExists(bookId);
    return Boolean(this.#db.prepare(`SELECT 1 FROM ai_book_grants JOIN books ON books.id = ai_book_grants.book_id
      WHERE book_id = ? AND account_id = ? AND target_hash = ?`).get(bookId, accountId, account.targetHash));
  }

  resolveModel(accountId: string, modelId: string): ResolvedAiModel | null {
    const account = this.#findAccount(accountId);
    const model = account?.models.get(modelId);
    if (!account || !model || !this.#modelEnabled(accountId, modelId)) return null;

    const apiKey = this.#credential(account);
    if (account.apiKeyEnv !== undefined && !apiKey) return null;
    return {
      accountId, modelId, baseUrl: account.baseUrl, apiKey, connectionKey: account.targetHash,
      local: account.local, structured: model.structured,
    };
  }

  persistTest(id: string, status: AiTestStatus, connectionKey?: string): AiTestResult {
    if (status !== "ok" && status !== "failed") throw new AdminInputError("invalid AI probe status");
    return withImmediateTransaction(this.#db, () => {
      const account = this.#requireAccount(id);
      const checked_at = new Date().toISOString();
      if (connectionKey === undefined || connectionKey === account.targetHash) {
        this.#db.prepare(`INSERT INTO ai_account_settings (account_id, test_status, tested_at, test_target) VALUES (?, ?, ?, ?)
          ON CONFLICT (account_id) DO UPDATE SET test_status = excluded.test_status,
            tested_at = excluded.tested_at, test_target = excluded.test_target`).run(id, status, checked_at, account.targetHash);
      }
      return { status, checked_at };
    });
  }

  #writeModel(accountId: string, model: ModelConfig, previousId?: string): AiModelDto {
    const store = this.#requireStore();
    return withImmediateTransaction(this.#db, () => {
      const stored = store.get("ai", accountId) ?? undefined;
      const account = this.#effectiveAccount(accountId, stored);
      if (!account) throw new AiSettingsNotFoundError("AI account not found");
      if (previousId !== undefined && !account.models.has(previousId)) {
        throw new AiSettingsNotFoundError("AI model not found");
      }
      if (previousId !== model.id && account.models.has(model.id)) {
        throw new AdminInputError("AI model id already exists in the account");
      }
      const replacesId = previousId !== undefined && previousId !== model.id;
      if (replacesId && !isAiCatalogModelId(model.id)) throw new AdminInputError("invalid AI model id");

      const overlay = this.#overlay(stored);
      const models = new Map(overlay.models?.map((model) => [model.id, model]));
      models.set(model.id, model);
      store.set("ai", accountId, { ...overlay, models: Array.from(models.values()) } satisfies AccountOverlay);
      if (replacesId) {
        // Jobs pin the previous ID. Keep its model and enablement so those jobs can continue.
        this.#setModelEnabled(accountId, model.id, true);
        const moved = this.#db.prepare(`UPDATE ai_default_model SET model_id = ?
          WHERE singleton = 1 AND account_id = ? AND model_id = ?`).run(model.id, accountId, previousId);
        if (moved.changes && !model.structured) {
          throw new AdminInputError("replacement for the default analysis model must support structured output");
        }
        return { ...model, enabled: true };
      }
      const state = this.#db.prepare("SELECT enabled FROM ai_model_settings WHERE account_id = ? AND model_id = ?")
        .get(accountId, model.id);
      return { ...model, enabled: state?.enabled !== 0 };
    });
  }

  #overlay(stored?: StoredAccount): AccountOverlay {
    // The AI settings writer owns this document schema in the shared store.
    return stored ? stored.config as AccountOverlay : {};
  }

  #effectiveAccount(id: string, stored?: StoredAccount): EffectiveAccount | undefined {
    const deployment = this.#deploymentAccounts.get(id);
    const overlay = this.#overlay(stored);
    const account = overlay.account ?? deployment;
    if (!account) return undefined;
    const models = new Map(deployment?.models);
    for (const model of overlay.models ?? []) models.set(model.id, model);
    return { ...account, id, models, storedCredential: stored?.credential };
  }

  #findAccount(id: string): EffectiveAccount | undefined {
    return this.#effectiveAccount(id, this.#store?.get("ai", id) ?? undefined);
  }

  #requireAccount(id: string): EffectiveAccount {
    const account = this.#findAccount(id);
    if (!account) throw new AiSettingsNotFoundError("AI account not found");
    return account;
  }

  #requireStore(): ProviderConfigStore {
    if (!this.#store) throw new AdminInputError("AI configuration store is unavailable");
    return this.#store;
  }

  #credential(account: EffectiveAccount): string | undefined {
    if (account.storedCredential !== undefined) return account.storedCredential ?? undefined;
    const name = account.apiKeyEnv;
    const value = name !== undefined && Object.hasOwn(this.#env, name) ? this.#env[name]?.trim() : undefined;
    return value && /^[\x21-\x7e]+$/.test(value) ? value : undefined;
  }

  #accountConfigDto(account: EffectiveAccount): AiAccountConfigDto {
    return {
      id: account.id,
      label: account.label,
      base_url: account.baseUrl,
      local: account.local,
      credential_configured: this.#credential(account) !== undefined,
    };
  }

  #bookExists(id: string): boolean {
    return Boolean(this.#db.prepare("SELECT 1 FROM books WHERE id = ?").get(id));
  }

  #requireBook(id: string): void {
    if (!this.#bookExists(id)) throw new AiSettingsNotFoundError("book not found");
  }

  #setModelEnabled(accountId: string, modelId: string, enabled: boolean): void {
    this.#db.prepare(`INSERT INTO ai_model_settings (account_id, model_id, enabled) VALUES (?, ?, ?)
      ON CONFLICT (account_id, model_id) DO UPDATE SET enabled = excluded.enabled`)
      .run(accountId, modelId, Number(enabled));
  }

  #modelEnabled(accountId: string, modelId: string): boolean {
    const row = this.#db.prepare(`SELECT
      COALESCE((SELECT enabled FROM ai_account_settings WHERE account_id = ?), 1) AND
      COALESCE((SELECT enabled FROM ai_model_settings WHERE account_id = ? AND model_id = ?), 1) AS enabled`)
      .get(accountId, accountId, modelId);
    return row?.enabled === 1;
  }

  #accountDto(account: AccountConfig): AiAccountDto {
    const state = this.#db.prepare("SELECT enabled, test_status, tested_at, test_target FROM ai_account_settings WHERE account_id = ?")
      .get(account.id) as AccountState | undefined;
    const rows = this.#db.prepare("SELECT model_id FROM ai_model_settings WHERE account_id = ? AND enabled = 0").all(account.id);
    const disabledModels = new Set(rows.map((row) => row.model_id));
    return {
      id: account.id,
      label: account.label,
      local: account.local,
      enabled: state?.enabled !== 0,
      models: Array.from(account.models.values(), (model) => ({ ...model, enabled: !disabledModels.has(model.id) })),
      last_test: state?.test_target === account.targetHash && state.test_status && state.tested_at
        ? { status: state.test_status, checked_at: state.tested_at }
        : null,
      usage: { quota: "unknown", balance: "unknown" },
    };
  }
}
