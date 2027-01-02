import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { withImmediateTransaction } from "../db.ts";
import { isLocalProviderHost } from '../local-endpoints.ts';
import type { ProviderConfigStore } from "../provider-config-store.ts";
import type { Gender, ProviderVoice, Voice } from "../types.ts";
import { publicVoice } from "./catalog.ts";
import { DEFAULT_FORMAT, FORMAT_CONTENT_TYPE } from "./formats.ts";
import { FISH_TTS_ENDPOINT, SPEECHIFY_TTS_ENDPOINT } from "./transport.ts";
import type { ManagedRoutingAccount, ManagedRoutingGroup, ManagedRoutingSettings, ManagedRoutingVoice } from "./managed-router.ts";
import type { PronunciationCapability, SpeechMeter } from './prepare-speech.ts';

export class TtsSettingsError extends Error {
  readonly status: 400 | 404;

  constructor(status: 400 | 404, message: string) {
    super(message);
    this.name = "TtsSettingsError";
    this.status = status;
  }
}

const VISIBILITIES = ["public", "group", "off"] as const;
const ROUTING_MODES = ["smart", "order", "rotate", "usage", "pace", "weight", "fast", "manual", "free"] as const;
const GENDERS = ["male", "female", "neutral", "unknown"] as const;
const BILLING_MODES = ["auto", "plan", "payg"] as const;
const ROUTER_VISIBILITY = { public: "standalone", group: "group_only", off: "disabled" } as const;
const DEPLOYMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f]/;
const MAX_ACCOUNTS_FILE_BYTES = 4 * 1024 * 1024;
const ACCOUNT_FIELDS = ["label", "local", "base_url", "region", "model", "model_label", "max_parallel",
  "billing", "free", "background_reserve_chars", "max_rendered_chars", "max_request_bytes", "speech_meters"] as const;
// Removed account fields that may still appear in pre-upgrade deployment catalogs and stored
// overlays. They are ignored (and stripped) on load so upgrading does not fail; the admin API
// keeps rejecting them like any other unexpected field.
const LEGACY_ACCOUNT_FIELDS = ["allow_storage"] as const;
const VOICE_FIELDS = ["label", "language", "gender", "provider_voice_id", "visibility", "pronunciation"] as const;
export const MANAGED_TTS_PROVIDERS = ['qwen', 'azure', 'mock', 'fish', 'speechify'] as const;

const DIRECT_TTS_CONNECTIONS = {
  fish: { endpoint: FISH_TTS_ENDPOINT, model: "s3-pro-free" },
  speechify: { endpoint: SPEECHIFY_TTS_ENDPOINT, model: "simba-3.5" },
} as const;

/** Known provider-model billing capability. Unknown models are never treated as free. */
export type TtsModelBilling = 'free' | 'paid' | 'unknown';

export function ttsModelBilling(provider: TtsConnection["provider"] | string, model?: string): TtsModelBilling {
  switch (provider) {
    case "mock":
    case "qwen": return "free";
    case "fish": {
      const resolved = model ?? DIRECT_TTS_CONNECTIONS.fish.model;
      if (resolved === "s3-pro-free") return "free";
      if (resolved === "s3-pro") return "paid";
      return "unknown";
    }
    case "speechify":
      return model === "simba-3.5" || model === "simba-3.2" ? "paid" : "unknown";
    case "azure": return "unknown";
    default: return "unknown";
  }
}

export function isFreeTtsModel(provider: TtsConnection["provider"] | string, model?: string): boolean {
  return ttsModelBilling(provider, model) === "free";
}

export type TtsVoiceVisibility = typeof VISIBILITIES[number];
export type TtsRouting = typeof ROUTING_MODES[number];
export type TtsGroupMember = { voice_id: string; weight: number };
export type TtsGroupDto = {
  id: string;
  label: string;
  language: string;
  gender: Gender;
  enabled: boolean;
  listed: boolean;
  /** Administrator declaration that the group members represent the same voice. */
  same_voice: boolean;
  routing: TtsRouting;
  members: TtsGroupMember[];
  manual_voice_id: string | null;
};
export type TtsPublicVoice = Voice & { kind: "voice" | "group"; max_text_codepoints?: number };
export type TtsVoiceDto = TtsPublicVoice & { visibility: TtsVoiceVisibility };
export type TtsAccountDto = {
  id: string;
  label: string;
  provider: TtsConnection["provider"];
  local: boolean;
  enabled: boolean;
  max_parallel: number;
  free: boolean;
  billing: TtsBillingMode;
  model_label?: string;
  voices: TtsVoiceDto[];
};
export type TtsBillingMode = typeof BILLING_MODES[number];
export type TtsAccountConfigDto = Omit<TtsAccountDto, "voices"> & {
  region?: string;
  model?: string;
  background_reserve_chars: number;
  credential_configured: boolean;
};

/** Connection details and provider voice identifiers are for server-side synthesis only. */
export type TtsConnection =
  | { provider: "qwen"; baseUrl: string; apiKey?: string }
  | { provider: "fish" | "speechify"; apiKey: string; model: string }
  | { provider: "azure"; region: string; apiKey: string }
  | { provider: "mock" };
export type TtsRoutingAccount = {
  id: string;
  provider: TtsConnection["provider"];
  local: boolean;
  maxParallel: number;
  free: boolean;
  billing: TtsBillingMode;
  connectionKey: string;
  backgroundReserveChars: number;
  quotaFile?: string;
  maxRenderedChars?: number;
  maxRequestBytes?: number;
  speechMeters?: readonly SpeechMeter[];
};
export type TtsRouterAccount = TtsRoutingAccount & ManagedRoutingAccount & { connection: TtsConnection };
export type TtsCandidate = {
  account: TtsRoutingAccount;
  connection: TtsConnection;
  voice: ProviderVoice;
  weight: number;
  maxTextCodepoints: number;
};
export type TtsResolvedTarget = {
  group: TtsGroupDto | null;
  candidates: TtsCandidate[];
  formats: string[];
  max_text_codepoints: number;
};

type ConfiguredVoice = {
  voice: ProviderVoice & { provider: TtsConnection["provider"] };
  visibility: TtsVoiceVisibility;
  pronunciation?: PronunciationCapability;
};
type ConfiguredAccount = {
  account: TtsRoutingAccount;
  connection: TtsConnection;
  label: string;
  modelLabel?: string;
  credentialReference?: string;
  voices: Map<string, ConfiguredVoice>;
};
type AccountOverlay = { created: boolean; provider: TtsConnection["provider"]; patch: Record<string, unknown> };
type VoiceOverlayRow = { voice_id: string; account_id: string; created: number; patch: string };
type VoiceEntry = ConfiguredVoice & { parent: ConfiguredAccount };
type VoiceFilters = { lang?: string; gender?: string; provider?: string };
type ResolveOptions = { bookId?: string; format?: string; admin?: boolean };
type GroupRow = Omit<TtsGroupDto, "enabled" | "listed" | "same_voice" | "members"> & {
  enabled: number; listed: number; same_voice: number;
};
type Invalid = (message: string) => never;

function badInput(message: string): never {
  throw new TtsSettingsError(400, message);
}

export function parseTtsAccountEnabled(body: unknown): boolean {
  return flag(fields(body, ["enabled"], "TTS account", badInput).enabled, "enabled", badInput);
}

export function parseTtsVoiceVisibility(body: unknown): TtsVoiceVisibility {
  return choice(fields(body, ["visibility"], "TTS voice", badInput).visibility, VISIBILITIES, "visibility", badInput);
}

export function ttsGroupRoutingMembers(group: TtsGroupDto): TtsGroupMember[] {
  return group.routing === "manual" ? group.members.filter(({ voice_id }) => voice_id === group.manual_voice_id) : group.members;
}

function configError(message: string): never {
  throw new Error(`PBS_TTS_ACCOUNTS ${message}`);
}

function storedConfigError(message: string): never {
  throw new Error(`Stored TTS configuration: ${message}`);
}

function fields(value: unknown, allowed: readonly string[], path: string, fail: Invalid): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${path} must be an object`);
  const object = value as Record<string, unknown>;
  if (Object.keys(object).some((key) => !allowed.includes(key))) fail(`${path} contains unexpected fields`);
  return object;
}

function text(value: unknown, path: string, fail: Invalid): string {
  if (typeof value !== "string" || !value.trim() || CONTROL_CHARACTERS.test(value)) {
    fail(`${path} must be a nonempty string without control characters`);
  }
  return value.trim();
}

function flag(value: unknown, path: string, fail: Invalid): boolean {
  if (typeof value !== "boolean") fail(`${path} must be a boolean`);
  return value;
}

function choice<T extends string>(value: unknown, choices: readonly T[], path: string, fail: Invalid): T {
  const match = choices.find((option) => option === value);
  if (match === undefined) fail(`${path} must be one of ${choices.join(", ")}`);
  return match;
}

function languageTag(value: unknown, path: string, fail: Invalid): string {
  const language = text(value, path, fail);
  try {
    new Intl.Locale(language);
  } catch {
    fail(`${path} must be a language tag`);
  }
  return language;
}

function deploymentId(value: unknown, path: string, fail: Invalid): string {
  if (typeof value !== "string" || !DEPLOYMENT_ID.test(value)) fail(`${path} must be a deployment ID`);
  return value;
}

function qwenBaseUrl(value: unknown, local: boolean, path: string, fail: Invalid): string {
  const authority = typeof value === "string" && /^https?:\/\/([^/]+)/i.exec(value);
  if (typeof value !== "string" || !authority || authority[1].includes("@") || /[\s\x00-\x1f\x7f\\?#]/.test(value)) {
    fail(`${path} must be an absolute HTTP(S) URL without userinfo, query or fragment`);
  }
  const url = URL.parse(value);
  if (!url || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) {
    fail(`${path} must use HTTPS for external accounts and HTTP(S) for local accounts`);
  }
  if (local && !isLocalProviderHost(url.hostname)) fail(`${path} local accounts must use localhost or a private IP address`);
  return url.href.replace(/\/+$/, "");
}

function keyFromEnv(value: unknown, env: NodeJS.ProcessEnv, path: string,
  replacement: () => string | null | undefined): { name: string; key?: string } {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    configError(`${path} must be an environment variable name`);
  }
  const configured = Object.hasOwn(env, value) ? env[value]?.trim() : undefined;
  const key = configured && /^[\x21-\x7e]+$/.test(configured) ? configured : replacement();
  if (key === undefined) configError(`${path} must reference a configured credential`);
  return { name: value, key: key ?? undefined };
}

function apiKey(connection: TtsConnection): string | undefined {
  return "apiKey" in connection ? connection.apiKey : undefined;
}

function parseConnection(
  input: Record<string, unknown>, provider: TtsConnection["provider"], local: boolean,
  path: string, fail: Invalid, key: string | undefined, keyField: "api_key_env" | "api_key",
): TtsConnection {
  if (provider === "fish" || provider === "speechify") {
    if (local || Object.hasOwn(input, "region") || Object.hasOwn(input, "base_url")) {
      fail(`${path} Fish and Speechify accounts are external and use fixed HTTPS endpoints`);
    }
    const model = Object.hasOwn(input, "model") ? input.model : DIRECT_TTS_CONNECTIONS[provider].model;
    if (typeof model !== "string" || !DEPLOYMENT_ID.test(model)) fail(`${path}.model must be a model ID`);
    if (key === undefined) fail(`${path}.${keyField} must provide a credential`);
    return { provider, apiKey: key, model };
  }
  if (Object.hasOwn(input, "model")) fail(`${path}.model is only supported for Fish and Speechify`);
  if (provider === "mock") {
    if (key !== undefined || ["base_url", "region", "api_key_env"].some((field) => Object.hasOwn(input, field))) {
      fail(`${path} mock accounts cannot configure a connection`);
    }
    return { provider };
  }
  if (provider === "azure") {
    if (local || Object.hasOwn(input, "base_url")) fail(`${path} Azure accounts are external and use region`);
    const region = input.region;
    if (typeof region !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(region) || region.length > 63) {
      fail(`${path}.region must be an Azure region name`);
    }
    if (key === undefined) fail(`${path}.${keyField} must provide a credential`);
    return { provider, region, apiKey: key };
  }
  if (Object.hasOwn(input, "region")) fail(`${path} Qwen accounts use base_url`);
  const baseUrl = qwenBaseUrl(input.base_url, local, `${path}.base_url`, fail);
  return key === undefined ? { provider, baseUrl } : { provider, baseUrl, apiKey: key };
}

function connectionTarget(connection: TtsConnection): string | null {
  switch (connection.provider) {
    case "fish":
    case "speechify": return DIRECT_TTS_CONNECTIONS[connection.provider].endpoint;
    case "qwen": return connection.baseUrl;
    case "azure": return connection.region;
    case "mock": return null;
  }
}

function connectionFields(connection: TtsConnection): { base_url?: string; region?: string; model?: string } {
  switch (connection.provider) {
    case "qwen": return { base_url: connection.baseUrl };
    case "azure": return { region: connection.region };
    case "fish":
    case "speechify": return { model: connection.model };
    case "mock": return {};
  }
}

function targetFields(connection: TtsConnection): { base_url?: string; region?: string } {
  if (connection.provider === "qwen" || connection.provider === "azure") return connectionFields(connection);
  return {};
}

function accountFields(entry: ConfiguredAccount) {
  const { local, maxParallel, free, billing, backgroundReserveChars, maxRenderedChars, maxRequestBytes, speechMeters } = entry.account;
  return { label: entry.label, local, max_parallel: maxParallel, free, billing,
    background_reserve_chars: backgroundReserveChars, model_label: entry.modelLabel, max_rendered_chars: maxRenderedChars,
    max_request_bytes: maxRequestBytes, speech_meters: speechMeters, ...connectionFields(entry.connection) };
}

function voiceFields({ voice, visibility, pronunciation }: ConfiguredVoice) {
  return { label: voice.label, language: voice.language, gender: voice.gender, provider_voice_id: voice.providerVoiceId, visibility, pronunciation };
}

function formatsFor(provider: TtsConnection["provider"]): string[] {
  if (provider === "qwen" || provider === "fish" || provider === "speechify") return [DEFAULT_FORMAT];
  const formats = [...FORMAT_CONTENT_TYPE.keys()];
  return provider === "mock" ? formats.filter((format) => format.startsWith("riff-")) : formats;
}

export function maxTextCodepoints(provider: TtsConnection["provider"]): number {
  if (provider === "qwen") return 240;
  if (provider === "fish" || provider === "speechify") return 500;
  return 2000;
}

function readAccountsFile(path: string): string {
  try {
    // Nonblocking open lets us reject a FIFO or device without waiting for input.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_ACCOUNTS_FILE_BYTES) throw new Error();
      // Bound the read even if the file grows after fstat.
      const bytes = Buffer.alloc(MAX_ACCOUNTS_FILE_BYTES + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (count === 0) break;
        offset += count;
      }
      if (offset > MAX_ACCOUNTS_FILE_BYTES) throw new Error();
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error("PBS_TTS_ACCOUNTS_FILE must be a readable UTF-8 regular file of at most 4 MiB");
  }
}

function optionalLimit(value: unknown, path: string, fail: Invalid): number | undefined {
  if (value === undefined || value === null) return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) fail(`${path} must be a positive safe integer`);
  return value;
}

function parseSpeechMeters(value: unknown, path: string, fail: Invalid): SpeechMeter[] | undefined {
  if (value === undefined || value === null) return;
  if (!Array.isArray(value) || value.length > 16) fail(`${path} must be an array with at most 16 entries`);
  const seen = new Set<string>();
  return value.map((entry) => {
    const meter = fields(entry, ['unit', 'basis', 'multiplier', 'currency'], path, fail);
    const unit = choice(meter.unit, ['characters', 'seconds', 'credits', 'requests', 'tokens', 'currency'], `${path}.unit`, fail);
    const basis = choice(meter.basis, ['text_codepoints', 'request_bytes', 'requests'], `${path}.basis`, fail);
    const multiplier = meter.multiplier;
    const currency = typeof meter.currency === 'string' && /^[A-Z]{3}$/u.test(meter.currency) ? meter.currency : undefined;
    if (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier <= 0 || multiplier > Number.MAX_SAFE_INTEGER ||
        (unit === 'currency' ? currency === undefined : meter.currency !== undefined)) fail(`${path} has an invalid multiplier or currency`);
    const key = currency ?? unit;
    if (seen.has(key)) fail(`${path} must not repeat a unit or currency`);
    seen.add(key);
    return { unit, basis, multiplier, ...(currency ? { currency } : {}) };
  });
}

function parseAccount(
  id: string, provider: TtsConnection["provider"], input: Record<string, unknown>, path: string, fail: Invalid,
  credential: { key?: string; reference?: string; field: "api_key_env" | "api_key" }, quotaFile?: string,
): ConfiguredAccount {
  const label = text(input.label, `${path}.label`, fail);
  const modelLabel = input.model_label === undefined ? undefined : text(input.model_label, `${path}.model_label`, fail);
  const local = flag(input.local, `${path}.local`, fail);
  const maxParallel = input.max_parallel === undefined ? 1 : input.max_parallel;
  if (typeof maxParallel !== "number" || !Number.isSafeInteger(maxParallel) || maxParallel < 1) {
    fail(`${path}.max_parallel must be a positive safe integer`);
  }
  const free = input.free === undefined ? false : flag(input.free, `${path}.free`, fail);
  const backgroundReserveChars = input.background_reserve_chars === undefined ? 0 : input.background_reserve_chars;
  if (typeof backgroundReserveChars !== "number" || !Number.isSafeInteger(backgroundReserveChars) || backgroundReserveChars < 0) {
    fail(`${path}.background_reserve_chars must be a nonnegative safe integer`);
  }
  const billing = input.billing === undefined ? "auto" : choice(input.billing, BILLING_MODES, `${path}.billing`, fail);
  const connection = parseConnection(input, provider, local, path, fail, credential.key, credential.field);
  if (free && ttsModelBilling(provider, "model" in connection ? connection.model : undefined) === "paid") {
    fail(`${path}.free cannot be enabled for a paid model`);
  }
  // Scope quota holds to the configured destination and credential reference.
  const connectionKey = createHash("sha256")
    .update(JSON.stringify([provider, local, connectionTarget(connection), credential.reference])).digest("hex");
  return { account: { id, provider, local, maxParallel, free, billing, quotaFile, connectionKey,
    backgroundReserveChars, maxRenderedChars: optionalLimit(input.max_rendered_chars, `${path}.max_rendered_chars`, fail),
    maxRequestBytes: optionalLimit(input.max_request_bytes, `${path}.max_request_bytes`, fail),
    speechMeters: parseSpeechMeters(input.speech_meters, `${path}.speech_meters`, fail) },
    connection, label, modelLabel, credentialReference: credential.reference, voices: new Map() };
}

function parseVoice(
  id: string, provider: TtsConnection["provider"], input: Record<string, unknown>, path: string, fail: Invalid,
): ConfiguredVoice {
  const voice: ConfiguredVoice["voice"] = {
    id,
    label: text(input.label, `${path}.label`, fail),
    language: languageTag(input.language, `${path}.language`, fail),
    gender: choice(input.gender, GENDERS, `${path}.gender`, fail),
    provider,
    providerVoiceId: text(input.provider_voice_id, `${path}.provider_voice_id`, fail),
    formats: formatsFor(provider),
    enabled: true,
  };
  const visibility = input.visibility === undefined ? "public"
    : choice(input.visibility, VISIBILITIES, `${path}.visibility`, fail);
  let pronunciation: PronunciationCapability | undefined;
  if (input.pronunciation !== undefined && input.pronunciation !== null) {
    const name = `${path}.pronunciation`;
    const value = fields(input.pronunciation, ['mode', 'model', 'language', 'voice'], name, fail);
    pronunciation = {
      mode: choice(value.mode, ['azure-ipa', 'fish-pinyin', 'speechify-sub'], `${name}.mode`, fail),
      model: deploymentId(value.model, `${name}.model`, fail), language: languageTag(value.language, `${name}.language`, fail),
      voice: text(value.voice, `${name}.voice`, fail),
    };
    if (!pronunciation.mode.startsWith(`${provider}-`)) fail(`${name}.mode must match the voice provider`);
  }
  return { voice, visibility, pronunciation };
}

function loadAccounts(env: NodeJS.ProcessEnv, store?: ProviderConfigStore): Map<string, ConfiguredAccount> {
  const accounts = new Map<string, ConfiguredAccount>();
  const filePath = env.PBS_TTS_ACCOUNTS_FILE;
  const source = filePath === undefined ? "PBS_TTS_ACCOUNTS" : "PBS_TTS_ACCOUNTS_FILE";
  const raw = filePath === undefined ? env.PBS_TTS_ACCOUNTS : readAccountsFile(filePath);
  if (raw === undefined) return accounts;
  let catalog: unknown;
  try {
    catalog = JSON.parse(raw);
  } catch {
    throw new Error(`${source} must contain valid JSON`);
  }
  if (!Array.isArray(catalog)) throw new Error(`${source} must be an array`);

  const voiceIds = new Set<string>();
  for (const [index, entry] of catalog.entries()) {
    const path = `[${index}]`;
    const { allow_storage: _legacyAllowStorage, ...input } = fields(entry,
      ["id", "provider", "api_key_env", "quota_file", "voices", ...ACCOUNT_FIELDS, ...LEGACY_ACCOUNT_FIELDS], path, configError);
    const id = deploymentId(input.id, `${path}.id`, configError);
    if (accounts.has(id)) configError(`${path}.id must be unique`);
    const provider = choice(input.provider, MANAGED_TTS_PROVIDERS, `${path}.provider`, configError);
    const quotaFile = input.quota_file === undefined ? undefined : text(input.quota_file, `${path}.quota_file`, configError);
    const credential = provider !== "mock" && (provider !== "qwen" || Object.hasOwn(input, "api_key_env"))
      ? keyFromEnv(input.api_key_env, env, `${path}.api_key_env`, () => store?.get("tts", id)?.credential) : undefined;
    const account = parseAccount(id, provider, { ...input, background_reserve_chars: input.background_reserve_chars ?? 0 },
      path, configError, { key: credential?.key, reference: credential?.name, field: "api_key_env" }, quotaFile);
    if (!Array.isArray(input.voices)) configError(`${path}.voices must be an array`);
    for (const [voiceIndex, entry] of input.voices.entries()) {
      const voicePath = `${path}.voices[${voiceIndex}]`;
      const value = fields(entry, ["id", ...VOICE_FIELDS], voicePath, configError);
      const voiceId = deploymentId(value.id, `${voicePath}.id`, configError);
      if (voiceIds.has(voiceId)) configError(`${voicePath}.id must be globally unique`);
      voiceIds.add(voiceId);
      account.voices.set(voiceId, parseVoice(voiceId, provider, value, voicePath, configError));
    }
    accounts.set(id, account);
  }
  return accounts;
}

export class ManagedTtsSettings implements ManagedRoutingSettings<TtsRouterAccount> {
  readonly #db: DatabaseSync;
  readonly #store?: ProviderConfigStore;
  readonly #catalogConfigured: boolean;
  readonly #catalogAccounts: Map<string, ConfiguredAccount>;
  #accounts = new Map<string, ConfiguredAccount>();
  #voices = new Map<string, VoiceEntry>();
  #accountOverlays = new Map<string, AccountOverlay>();
  #readRevision?: StatementSync;
  #revision: number | null | undefined;

  constructor(db: DatabaseSync, env: NodeJS.ProcessEnv = process.env, store?: ProviderConfigStore) {
    this.#db = db;
    this.#store = store;
    this.#catalogConfigured = env.PBS_TTS_ACCOUNTS_FILE !== undefined || env.PBS_TTS_ACCOUNTS !== undefined;
    this.#catalogAccounts = loadAccounts(env, store);
    if (this.#catalogConfigured || this.#db.prepare(`SELECT 1 FROM sqlite_schema
      WHERE type = 'table' AND name = 'managed_tts_groups'`).get()) this.#ensureSchema();
    this.#syncCatalog();
  }

  get managed(): boolean {
    this.#syncCatalog();
    return this.#catalogConfigured || this.#accounts.size > 0;
  }

  #ensureSchema(): void {
    withImmediateTransaction(this.#db, () => {
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS managed_tts_accounts (
          account_id TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
        );
        CREATE TABLE IF NOT EXISTS managed_tts_voices (
          voice_id TEXT PRIMARY KEY,
          visibility TEXT NOT NULL CHECK (visibility IN ('public', 'group', 'off'))
        );
        CREATE TABLE IF NOT EXISTS managed_tts_groups (
          id TEXT PRIMARY KEY,
          label TEXT NOT NULL,
          language TEXT NOT NULL,
          gender TEXT NOT NULL,
          enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
          listed INTEGER NOT NULL CHECK (listed IN (0, 1)),
          routing TEXT NOT NULL,
          manual_voice_id TEXT,
          same_voice INTEGER NOT NULL DEFAULT 0 CHECK (same_voice IN (0, 1))
        );
        CREATE TABLE IF NOT EXISTS managed_tts_group_members (
          group_id TEXT NOT NULL REFERENCES managed_tts_groups(id) ON DELETE CASCADE,
          voice_id TEXT NOT NULL,
          position INTEGER NOT NULL,
          weight REAL NOT NULL CHECK (weight > 0),
          PRIMARY KEY (group_id, voice_id),
          UNIQUE (group_id, position)
        );
        CREATE TABLE IF NOT EXISTS managed_tts_voice_configs (
          voice_id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL,
          created INTEGER NOT NULL CHECK (created IN (0, 1)),
          patch TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS managed_tts_config_revision (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          revision INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO managed_tts_config_revision (id, revision) VALUES (1, 0);
      `);
      if (!this.#db.prepare("PRAGMA table_info(managed_tts_groups)").all().some(({ name }) => name === "same_voice")) {
        this.#db.exec(`ALTER TABLE managed_tts_groups
          ADD COLUMN same_voice INTEGER NOT NULL DEFAULT 0 CHECK (same_voice IN (0, 1))`);
      }
    });
  }

  accounts(): TtsAccountDto[] {
    this.#syncCatalog();
    return Array.from(this.#accounts.values(), (account) => this.#accountDto(account));
  }

  createAccount(body: unknown): TtsAccountConfigDto {
    const store = this.#accountStore();
    const { id: requestedId, provider: requestedProvider, api_key, ...patch } = fields(body,
      ["id", "provider", "api_key", ...ACCOUNT_FIELDS], "TTS account", badInput);
    const id = deploymentId(requestedId, "id", badInput);
    const provider = choice(requestedProvider, MANAGED_TTS_PROVIDERS, "provider", badInput);
    const key = this.#explicitKey(api_key);
    const entry = parseAccount(id, provider, patch, "TTS account", badInput,
      { key, reference: key === undefined ? undefined : `stored:${id}`, field: "api_key" });
    this.#ensureSchema();
    return withImmediateTransaction(this.#db, () => {
      this.#syncCatalog();
      if (this.#accounts.has(id) || this.#accountOverlays.has(id)) badInput("TTS account id must be unique");
      store.set("tts", id, { created: true, provider, patch: { ...patch, ...targetFields(entry.connection) } }, key);
      this.#writeAccountEnabled(id, true);
      this.#advanceRevision();
      return this.#accountConfigDto(entry);
    });
  }

  accountConfig(id: string): TtsAccountConfigDto {
    return this.#accountConfigDto(this.#getAccount(id));
  }

  saveAccountConfig(id: string, body: unknown): TtsAccountConfigDto {
    const store = this.#accountStore();
    const { api_key, ...patch } = fields(body, ["api_key", ...ACCOUNT_FIELDS], "TTS account", badInput);
    const key = this.#explicitKey(api_key);
    return withImmediateTransaction(this.#db, () => {
      const current = this.#getAccount(id);
      const { provider, quotaFile } = current.account;
      const previousKey = apiKey(current.connection);
      const entry = parseAccount(id, provider, { ...accountFields(current), ...patch }, "TTS account", badInput,
        { key: key ?? previousKey, reference: key === undefined ? current.credentialReference : `stored:${id}`, field: "api_key" }, quotaFile);
      const moved = connectionTarget(current.connection) !== connectionTarget(entry.connection);
      if (moved && previousKey !== undefined && key === undefined) badInput("api_key is required when changing the connection target");
      const overlay = this.#accountOverlays.get(id) ?? { created: false, provider, patch: {} };
      delete patch.base_url;
      delete patch.region;
      // Pin the destination with a stored credential. An equivalent target update keeps the legacy binding.
      const destination = moved || key !== undefined ? targetFields(entry.connection) : {};
      store.set("tts", id, { ...overlay, patch: { ...overlay.patch, ...patch, ...destination } }, moved ? key ?? null : key);
      this.#advanceRevision();
      return this.#accountConfigDto(entry);
    });
  }

  createVoice(accountId: string, body: unknown): TtsVoiceDto {
    const { id, ...patch } = fields(body, ["id", ...VOICE_FIELDS], "TTS voice", badInput);
    return this.#saveVoiceConfig(accountId, deploymentId(id, "id", badInput), patch, true);
  }

  saveVoiceConfig(accountId: string, voiceId: string, body: unknown): TtsVoiceDto {
    const patch = fields(body, VOICE_FIELDS, "TTS voice", badInput);
    return this.#saveVoiceConfig(accountId, voiceId, patch, false);
  }

  updateAccount(id: string, body: unknown): TtsAccountDto {
    const account = this.#getAccount(id);
    this.#writeAccountEnabled(id, parseTtsAccountEnabled(body));
    return this.#accountDto(account);
  }

  setVoiceVisibility(voiceId: string, body: unknown): TtsVoiceDto {
    this.#syncCatalog();
    const entry = this.#voices.get(voiceId);
    if (!entry) throw new TtsSettingsError(404, "TTS voice not found");
    this.#writeVoiceVisibility(voiceId, parseTtsVoiceVisibility(body));
    return this.#voiceDto(entry, this.#accountEnabled(entry.parent.account.id));
  }

  listGroups(): TtsGroupDto[] {
    if (!this.managed) return [];
    const rows = this.#db.prepare("SELECT * FROM managed_tts_groups ORDER BY label, id").all() as GroupRow[];
    return rows.map((row) => this.#groupDto(row));
  }

  createGroup(body: unknown): TtsGroupDto {
    this.#requireManaged();
    const group = this.#parseGroup(`group:${randomUUID()}`, body);
    return withImmediateTransaction(this.#db, () => {
      this.#db.prepare(`INSERT INTO managed_tts_groups (id, label, language, gender, enabled, listed, routing, manual_voice_id, same_voice)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(group.id, group.label, group.language, group.gender,
        Number(group.enabled), Number(group.listed), group.routing, group.manual_voice_id, Number(group.same_voice));
      this.#writeMembers(group);
      return group;
    });
  }

  previewGroupUpdate(id: string, body: unknown): TtsGroupDto {
    this.#requireManaged();
    const current = this.#getGroup(id);
    if (!current) throw new TtsSettingsError(404, "TTS voice group not found");
    return this.#parseGroup(id, body, current);
  }

  updateGroup(id: string, body: unknown): TtsGroupDto {
    this.#requireManaged();
    return withImmediateTransaction(this.#db, () => {
      const group = this.previewGroupUpdate(id, body);
      this.#db.prepare(`UPDATE managed_tts_groups SET label = ?, language = ?, gender = ?, enabled = ?, listed = ?,
        routing = ?, manual_voice_id = ?, same_voice = ? WHERE id = ?`).run(group.label, group.language, group.gender,
        Number(group.enabled), Number(group.listed), group.routing, group.manual_voice_id, Number(group.same_voice), id);
      this.#writeMembers(group);
      return group;
    });
  }

  deleteGroup(id: string): void {
    this.#requireManaged();
    const result = this.#db.prepare("DELETE FROM managed_tts_groups WHERE id = ?").run(id);
    if (!result.changes) throw new TtsSettingsError(404, "TTS voice group not found");
  }

  publicVoices(filters: VoiceFilters = {}): TtsPublicVoice[] {
    this.#syncCatalog();
    const voices: TtsPublicVoice[] = [];
    for (const entry of this.#voices.values()) {
      const candidate = this.#candidate(entry, 1, false);
      if (candidate) voices.push({ ...publicVoice(candidate.voice), kind: "voice", max_text_codepoints: candidate.maxTextCodepoints });
    }
    for (const group of this.listGroups()) {
      if (!group.enabled || !group.listed) continue;
      const target = this.#resolveGroup(group);
      voices.push({
        id: group.id, label: group.label, language: group.language, gender: group.gender,
        provider: "group", kind: "group", enabled: target !== null,
        formats: target?.formats ?? [DEFAULT_FORMAT], max_text_codepoints: target?.max_text_codepoints ?? 2000,
      });
    }
    return voices.filter((voice) =>
      (!filters.lang || voice.language.toLowerCase().startsWith(filters.lang.toLowerCase())) &&
      (!filters.gender || voice.gender === filters.gender) &&
      (!filters.provider || voice.provider === filters.provider));
  }

  /** The admin option is for fixed-text previews. Book playback must also enforce the reader ACL. */
  resolveTarget(voiceId: string, { bookId, format, admin = false }: ResolveOptions = {}): TtsResolvedTarget | null {
    if (!this.managed) return null;
    const entry = this.#voices.get(voiceId);
    const group = entry ? null : this.#getGroup(voiceId);
    const adminPreview = admin && bookId === undefined;
    const candidate = entry ? this.#candidate(entry, 1, adminPreview) : null;
    const target = group?.enabled && (group.listed || adminPreview)
      ? this.#resolveGroup(group)
      : candidate ? this.#target(null, [candidate]) : null;
    if (!target) return null;
    if (format !== undefined && !target.formats.includes(format)) return { ...target, candidates: [] };
    if (bookId === undefined) return target;
    return { ...target, candidates: target.candidates.filter(({ account }) => this.checkBookAccess(bookId, account.id)) };
  }

  /** These projections are for the in-process router and may include provider credentials. */
  listRoutingAccounts(): TtsRouterAccount[] {
    this.#syncCatalog();
    return Array.from(this.#accounts.values(), ({ account, connection }) => ({
      ...account,
      connection: { ...connection },
      enabled: this.#accountEnabled(account.id),
      maxConcurrency: account.maxParallel,
      maxChars: maxTextCodepoints(account.provider),
      maxRenderedChars: account.provider === 'qwen' ? Math.min(240, account.maxRenderedChars ?? Infinity) : account.maxRenderedChars,
    }));
  }

  getRoutingVoice(id: string): ManagedRoutingVoice | null {
    this.#syncCatalog();
    const entry = this.#voices.get(id);
    if (!entry) return null;
    const visibility = this.#visibility(entry);
    const connection = entry.parent.connection;
    return {
      ...entry.voice,
      formats: [...entry.voice.formats],
      accountId: entry.parent.account.id,
      visibility: ROUTER_VISIBILITY[visibility],
      pronunciation: entry.pronunciation && { ...entry.pronunciation },
      enabled: visibility !== "off" && this.#accountEnabled(entry.parent.account.id),
      free: isFreeTtsModel(entry.parent.account.provider, "model" in connection ? connection.model : undefined),
    };
  }

  getRoutingGroup(id: string): (ManagedRoutingGroup & { sameVoice: boolean }) | null {
    const group = this.managed ? this.#getGroup(id) : null;
    if (!group) return null;
    return {
      id, enabled: group.enabled, listed: group.listed, routing: group.routing, manualVoiceId: group.manual_voice_id,
      sameVoice: group.same_voice,
      members: group.members.map(({ voice_id, weight }) => ({ voiceId: voice_id, weight })),
    };
  }

  canSendBook(bookId: string, accountId: string): boolean {
    return this.checkBookAccess(bookId, accountId);
  }

  /** Reader ACL and content-version checks belong to the caller. */
  checkBookAccess(bookId: string, accountId: string): boolean {
    this.#syncCatalog();
    return this.#accounts.has(accountId) && this.#accountEnabled(accountId) && this.#bookExists(bookId);
  }

  #syncCatalog(): void {
    if (!this.#readRevision && this.#db.prepare(`SELECT 1 FROM sqlite_schema
      WHERE type = 'table' AND name = 'managed_tts_config_revision'`).get()) {
      this.#readRevision = this.#db.prepare("SELECT revision FROM managed_tts_config_revision WHERE id = 1");
    }
    const revision = (this.#readRevision?.get()?.revision as number | undefined) ?? null;
    if (revision === this.#revision) return;

    const accounts = new Map(this.#catalogAccounts);
    const overlays = new Map<string, AccountOverlay>();
    for (const { id, config, credential } of this.#store?.list("tts") ?? []) {
      const path = "account overlay";
      const value = fields(config, ["created", "provider", "patch"], path, storedConfigError);
      const created = flag(value.created, `${path}.created`, storedConfigError);
      const provider = choice(value.provider, MANAGED_TTS_PROVIDERS, `${path}.provider`, storedConfigError);
      const { allow_storage: _legacyAllowStorage, ...patch } = fields(value.patch,
        [...ACCOUNT_FIELDS, ...LEGACY_ACCOUNT_FIELDS], `${path}.patch`, storedConfigError);
      overlays.set(id, { created, provider, patch });
      const catalogAccount = this.#catalogAccounts.get(id);
      if (!created && !catalogAccount) continue;
      if ((created && catalogAccount) || (catalogAccount && catalogAccount.account.provider !== provider)) {
        storedConfigError("account overlay conflicts with the deployment catalog");
      }
      const catalogCredential = credential === undefined && catalogAccount !== undefined;
      const account = parseAccount(id, provider, { ...(catalogAccount && accountFields(catalogAccount)), ...patch }, path, storedConfigError, {
        key: catalogCredential ? apiKey(catalogAccount!.connection) : credential ?? undefined,
        reference: catalogCredential ? catalogAccount!.credentialReference : typeof credential === "string" ? `stored:${id}` : undefined,
        field: "api_key",
      }, catalogAccount?.account.quotaFile);
      if (catalogCredential && connectionTarget(account.connection) !== connectionTarget(catalogAccount!.connection)) {
        storedConfigError("a deployment credential cannot be used for an overridden connection target");
      }
      if (catalogAccount) account.voices = catalogAccount.voices;
      accounts.set(id, account);
    }

    const voiceOwners = new Map<string, string>();
    for (const [id, account] of accounts) {
      account.voices.forEach((_, voiceId) => voiceOwners.set(voiceId, id));
    }
    const patchedAccounts = new Set<string>();
    const rows = revision === null ? [] : this.#db.prepare("SELECT * FROM managed_tts_voice_configs ORDER BY rowid").all() as VoiceOverlayRow[];
    for (const { voice_id, account_id, created, patch } of rows) {
      const account = accounts.get(account_id);
      if (!account) continue;
      const owner = voiceOwners.get(voice_id);
      if (owner !== undefined && (created || owner !== account_id)) {
        storedConfigError("voice overlay conflicts with the deployment catalog");
      }
      const catalogVoice = account.voices.get(voice_id);
      if (!created && !catalogVoice) continue;
      const voice = parseVoice(voice_id, account.account.provider, { ...(catalogVoice && voiceFields(catalogVoice)), ...JSON.parse(patch) },
        "voice overlay", storedConfigError);
      if (!patchedAccounts.has(account_id)) {
        accounts.set(account_id, { ...account, voices: new Map(account.voices) });
        patchedAccounts.add(account_id);
      }
      accounts.get(account_id)!.voices.set(voice_id, voice);
      voiceOwners.set(voice_id, account_id);
    }

    const voices = new Map<string, VoiceEntry>();
    for (const parent of accounts.values()) {
      for (const voice of parent.voices.values()) voices.set(voice.voice.id, { ...voice, parent });
    }
    this.#accounts = accounts;
    this.#voices = voices;
    this.#accountOverlays = overlays;
    this.#revision = revision;
  }

  #advanceRevision(): void {
    this.#db.exec("UPDATE managed_tts_config_revision SET revision = revision + 1 WHERE id = 1");
  }

  #getAccount(id: string): ConfiguredAccount {
    this.#syncCatalog();
    const account = this.#accounts.get(id);
    if (!account) throw new TtsSettingsError(404, "TTS account not found");
    return account;
  }

  #accountStore(): ProviderConfigStore {
    if (!this.#store) throw new TtsSettingsError(404, "TTS account configuration is unavailable");
    return this.#store;
  }

  #explicitKey(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length > 4096 || !/^[\x21-\x7e]+$/.test(value)) {
      badInput("api_key must be a nonempty printable credential of at most 4096 characters");
    }
    return value;
  }

  #saveVoiceConfig(id: string, voiceId: string, { visibility, ...patch }: Record<string, unknown>, create: boolean): TtsVoiceDto {
    return withImmediateTransaction(this.#db, () => {
      const account = this.#getAccount(id);
      const entry = this.#voices.get(voiceId);
      const stored = this.#db.prepare("SELECT * FROM managed_tts_voice_configs WHERE voice_id = ?").get(voiceId) as VoiceOverlayRow | undefined;
      if (create && (entry || stored)) badInput("TTS voice id must be globally unique");
      if (!create && entry?.parent.account.id !== id) throw new TtsSettingsError(404, "TTS voice not found");
      const config = parseVoice(voiceId, account.account.provider,
        { ...(entry && voiceFields(entry)), ...patch, ...(visibility === undefined ? {} : { visibility }) }, "TTS voice", badInput);
      if (create || visibility !== undefined) this.#writeVoiceVisibility(voiceId, config.visibility);
      const overlay = { ...(stored && JSON.parse(stored.patch)), ...patch };
      this.#db.prepare(`INSERT INTO managed_tts_voice_configs (voice_id, account_id, created, patch) VALUES (?, ?, ?, ?)
        ON CONFLICT (voice_id) DO UPDATE SET patch = excluded.patch`).run(voiceId, id, Number(create || stored?.created === 1), JSON.stringify(overlay));
      this.#advanceRevision();
      return this.#voiceDto(config, this.#accountEnabled(id));
    });
  }

  #writeAccountEnabled(id: string, enabled: boolean): void {
    this.#db.prepare(`INSERT INTO managed_tts_accounts (account_id, enabled) VALUES (?, ?)
      ON CONFLICT (account_id) DO UPDATE SET enabled = excluded.enabled`).run(id, Number(enabled));
  }

  #writeVoiceVisibility(id: string, visibility: TtsVoiceVisibility): void {
    this.#db.prepare(`INSERT INTO managed_tts_voices (voice_id, visibility) VALUES (?, ?)
      ON CONFLICT (voice_id) DO UPDATE SET visibility = excluded.visibility`).run(id, visibility);
  }

  #requireManaged(): void {
    if (!this.managed) throw new TtsSettingsError(404, "managed TTS is unavailable");
  }

  #bookExists(id: string): boolean {
    return Boolean(this.#db.prepare("SELECT 1 FROM books WHERE id = ?").get(id));
  }

  #accountEnabled(id: string): boolean {
    return this.#db.prepare("SELECT enabled FROM managed_tts_accounts WHERE account_id = ?").get(id)?.enabled !== 0;
  }

  #visibility(entry: ConfiguredVoice): TtsVoiceVisibility {
    const row = this.#db.prepare("SELECT visibility FROM managed_tts_voices WHERE voice_id = ?").get(entry.voice.id);
    return (row?.visibility as TtsVoiceVisibility | undefined) ?? entry.visibility;
  }

  #voiceDto(entry: ConfiguredVoice, accountEnabled: boolean): TtsVoiceDto {
    const visibility = this.#visibility(entry);
    return {
      ...publicVoice(entry.voice), formats: [...entry.voice.formats], kind: "voice", visibility,
      max_text_codepoints: maxTextCodepoints(entry.voice.provider),
      enabled: accountEnabled && visibility !== "off",
    };
  }

  #accountSummary(entry: ConfiguredAccount): Omit<TtsAccountDto, "voices"> {
    const { id, provider, local, maxParallel, free, billing } = entry.account;
    return { id, label: entry.label, provider, local, enabled: this.#accountEnabled(id), max_parallel: maxParallel, free, billing,
      ...(entry.modelLabel ? { model_label: entry.modelLabel } : {}) };
  }

  #accountDto(entry: ConfiguredAccount): TtsAccountDto {
    const summary = this.#accountSummary(entry);
    return { ...summary, voices: Array.from(entry.voices.values(), (voice) => this.#voiceDto(voice, summary.enabled)) };
  }

  #accountConfigDto(entry: ConfiguredAccount): TtsAccountConfigDto {
    const { region, model } = connectionFields(entry.connection);
    return { ...this.#accountSummary(entry), region, model, background_reserve_chars: entry.account.backgroundReserveChars,
      credential_configured: apiKey(entry.connection) !== undefined };
  }

  #groupDto(row: GroupRow): TtsGroupDto {
    const members = this.#db.prepare(`SELECT voice_id, weight FROM managed_tts_group_members
      WHERE group_id = ? ORDER BY position`).all(row.id) as TtsGroupMember[];
    return { ...row, enabled: Boolean(row.enabled), listed: Boolean(row.listed), same_voice: Boolean(row.same_voice),
      members: members.map((member) => ({ ...member })) };
  }

  #getGroup(id: string): TtsGroupDto | null {
    const row = this.#db.prepare("SELECT * FROM managed_tts_groups WHERE id = ?").get(id) as GroupRow | undefined;
    return row ? this.#groupDto(row) : null;
  }

  #parseGroup(id: string, body: unknown, current?: TtsGroupDto): TtsGroupDto {
    const patch = fields(body, ["label", "language", "gender", "enabled", "listed", "same_voice", "routing", "members", "manual_voice_id"],
      "TTS voice group", badInput);
    const value = { enabled: true, listed: true, same_voice: false, routing: "smart", members: [], manual_voice_id: null,
      ...current, ...patch };
    const label = text(value.label, "label", badInput);
    const language = languageTag(value.language, "language", badInput);
    const gender = choice(value.gender, GENDERS, "gender", badInput);
    const enabled = flag(value.enabled, "enabled", badInput);
    const listed = flag(value.listed, "listed", badInput);
    const sameVoice = flag(value.same_voice, "same_voice", badInput);
    const routing = choice(value.routing, ROUTING_MODES, "routing", badInput);
    if (!Array.isArray(value.members)) badInput("members must be an array");
    const members: TtsGroupMember[] = [];
    const existingIds = new Set(current?.members.map((member) => member.voice_id));
    const ids = new Set<string>();
    for (const item of value.members) {
      const member = fields(item, ["voice_id", "weight"], "group member", badInput);
      const voiceId = member.voice_id;
      const weight = member.weight === undefined ? 1 : member.weight;
      if (typeof voiceId !== "string" || (!this.#voices.has(voiceId) && !existingIds.has(voiceId))) {
        badInput("group members must reference configured voices");
      }
      if (ids.has(voiceId)) badInput("group member voice_id must be unique");
      if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0 || weight > Number.MAX_SAFE_INTEGER) {
        badInput("group member weight must be a positive finite number no larger than Number.MAX_SAFE_INTEGER");
      }
      ids.add(voiceId);
      members.push({ voice_id: voiceId, weight });
    }
    const manualVoiceId = value.manual_voice_id;
    if (manualVoiceId !== null && (typeof manualVoiceId !== "string" || !ids.has(manualVoiceId))) {
      badInput("manual_voice_id must reference a group member or be null");
    }
    if (routing === "manual" && manualVoiceId === null) badInput("manual routing requires manual_voice_id");
    return { id, label, language, gender, enabled, listed, same_voice: sameVoice, routing, members, manual_voice_id: manualVoiceId };
  }

  #writeMembers(group: TtsGroupDto): void {
    this.#db.prepare("DELETE FROM managed_tts_group_members WHERE group_id = ?").run(group.id);
    const insert = this.#db.prepare("INSERT INTO managed_tts_group_members (group_id, voice_id, position, weight) VALUES (?, ?, ?, ?)");
    for (const [index, member] of group.members.entries()) insert.run(group.id, member.voice_id, index, member.weight);
  }

  #candidate(entry: VoiceEntry, weight: number, inGroup: boolean): TtsCandidate | null {
    const { account, connection } = entry.parent;
    const visibility = this.#visibility(entry);
    if (visibility === "off" || (!inGroup && visibility !== "public") || !this.#accountEnabled(account.id)) return null;
    if (account.free && ttsModelBilling(account.provider, "model" in connection ? connection.model : undefined) === "paid") {
      return null;
    }
    return {
      account: { ...account }, connection: { ...connection }, weight,
      voice: { ...entry.voice, formats: [...entry.voice.formats] }, maxTextCodepoints: maxTextCodepoints(account.provider),
    };
  }

  #resolveGroup(group: TtsGroupDto): TtsResolvedTarget | null {
    const candidates: TtsCandidate[] = [];
    for (const member of ttsGroupRoutingMembers(group)) {
      const entry = this.#voices.get(member.voice_id);
      const candidate = entry && this.#candidate(entry, member.weight, true);
      if (candidate) candidates.push(candidate);
    }
    return candidates.length > 0 ? this.#target(group, candidates) : null;
  }

  #target(group: TtsGroupDto | null, candidates: TtsCandidate[]): TtsResolvedTarget {
    const formats = candidates[0].voice.formats.filter((format) =>
      candidates.every(({ voice }) => voice.formats.includes(format)));
    const maxText = candidates.reduce((limit, candidate) => Math.min(limit, candidate.maxTextCodepoints), Infinity);
    return { group, candidates, formats, max_text_codepoints: maxText };
  }
}
